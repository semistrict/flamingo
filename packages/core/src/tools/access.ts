import {
  assertedBatchResult,
  createId,
  FlamingoError,
  isBatchAssertOperation,
  isExtensionPath,
  isReservedPath,
  MAX_BATCH_ASSERTS,
  parseCollectionPath,
  parseDocumentPath,
  type BatchAssertOperation,
  type BatchOperation,
  type BatchWriteOperation,
  type QueryRequest,
  type QueryResponse,
  type RecordEnvelope,
} from "@flamingo/protocol";
import { queryScopeCoversDocument, queryScopeOf } from "../indexing.ts";

/**
 * How tools reach their database, as one caller (with the running tool stamped on its auth):
 * implemented by each runtime over its storage (Cloudflare: `DatabaseDO` RPC). Every call is
 * checked by Security Rules and applied atomically on its own; tools get their consistency from
 * {@link MutationSession} on top of it.
 */
export interface ToolDatabase {
  get(path: string): Promise<RecordEnvelope | null>;
  query(request: QueryRequest): Promise<QueryResponse>;
  /**
   * Apply `operations` atomically. `actingTools` (one per operation) names the tool each operation
   * was made by, so Security Rules judge it as that tool (a mutation commits the writes of the
   * tools it called in its own batch).
   */
  batch(
    operations: BatchOperation[],
    options?: { actingTools?: ReadonlyArray<string | null> },
  ): Promise<{ results: unknown[]; commitSeq?: number }>;
}

/** What `ctx.db` does for one kind of tool. Inputs are already validated. */
export interface ToolDataAccess {
  get(path: string): Promise<RecordEnvelope | null>;
  query(request: QueryRequest): Promise<QueryResponse>;
  /** Apply (or, in a mutation, stage) writes and preconditions; resolves with one result per operation. */
  batch(operations: BatchOperation[]): Promise<unknown[]>;
}

/** Tools never write the `flamingo:` collections (they could rewrite tools, pages or API credentials) or extension namespaces. */
export function assertToolWritable(op: BatchOperation): void {
  if (isBatchAssertOperation(op)) return;
  const path = op.op === "create" ? op.collection : op.path;
  if (isReservedPath(path)) {
    throw new FlamingoError("FORBIDDEN_SCOPE", `Tools cannot write to '${path}': the flamingo: collections are managed by database owners.`, {
      hint: "Owners and developers install tools, pages and outside APIs with tools_manage, records_mutate or the Inspector.",
    });
  }
  if (isExtensionPath(path)) {
    throw new FlamingoError("FORBIDDEN_SCOPE", `Tools cannot write to '${path}': extension namespaces (ext:*) belong to their extensions.`);
  }
}

/**
 * A `query` tool's access: reads only, through the access it wraps (the database itself, or the
 * session of the mutation that called it, so its reads are checked when that mutation commits).
 */
export class ReadOnlyAccess implements ToolDataAccess {
  readonly #inner: ToolDataAccess;
  readonly #tool: string;

  constructor(inner: ToolDataAccess, tool: string) {
    this.#inner = inner;
    this.#tool = tool;
  }

  get(path: string): Promise<RecordEnvelope | null> {
    return this.#inner.get(path);
  }

  query(request: QueryRequest): Promise<QueryResponse> {
    return this.#inner.query(request);
  }

  async batch(operations: BatchOperation[]): Promise<unknown[]> {
    if (operations.some((op) => !isBatchAssertOperation(op))) {
      throw new FlamingoError("FORBIDDEN_SCOPE", `Tool '${this.#tool}' is a query: it cannot write.`, {
        hint: "Declare the tool with kind 'mutation' (or 'action') to let it write.",
      });
    }
    return this.#inner.batch(operations);
  }
}

/** An `action`'s (and `tools_run` code's) access: every call applies at once. */
export class DirectAccess implements ToolDataAccess {
  readonly #db: ToolDatabase;

  constructor(db: ToolDatabase) {
    this.#db = db;
  }

  get(path: string): Promise<RecordEnvelope | null> {
    return this.#db.get(path);
  }

  query(request: QueryRequest): Promise<QueryResponse> {
    return this.#db.query(request);
  }

  async batch(operations: BatchOperation[]): Promise<unknown[]> {
    operations.forEach(assertToolWritable);
    return (await this.#db.batch(operations)).results;
  }
}

/** One staged operation, and the tool that made it. */
interface Tagged<T> {
  op: T;
  tool: string;
}

/**
 * One call's part of a {@link MutationSession}: the top-level mutation's, or a nested call's
 * inside it. What a call stages belongs to its scope; when the call fails, its scope dies, and so
 * does everything staged in it or in the scopes of the calls it made, whenever they stage (tool
 * code may run calls concurrently, and a failed call may leave descendants still running).
 */
export class SessionScope {
  readonly parent: SessionScope | null;
  readonly #children: SessionScope[] = [];
  #state: "running" | "finished" | "failed" = "running";

  constructor(parent: SessionScope | null) {
    this.parent = parent;
  }

  /** The scope of a call made from this one (running until it finishes or fails). */
  child(): SessionScope {
    const scope = new SessionScope(this);
    this.#children.push(scope);
    return scope;
  }

  /** This call returned. */
  finish(): void {
    if (this.#state === "running") this.#state = "finished";
  }

  /** This call failed: discard what it and the calls inside it staged, and refuse more. */
  fail(): void {
    this.#state = "failed";
  }

  /** A live call, at or below this scope, that has not returned yet (failed calls' are ignored). */
  runningCall(): SessionScope | null {
    if (this.#state === "failed") return null;
    if (this.#state === "running" && this.parent) return this;
    for (const child of this.#children) {
      const running = child.runningCall();
      if (running) return running;
    }
    return null;
  }

  /** Whether neither this call nor any call it is inside has failed. */
  get live(): boolean {
    for (let scope: SessionScope | null = this; scope; scope = scope.parent) {
      if (scope.#state === "failed") return false;
    }
    return true;
  }
}

/** One staged operation, the tool that made it, and the call's scope. */
interface Staged<T> extends Tagged<T> {
  scope: SessionScope;
}

/**
 * One top-level `mutation` call (with the query and mutation tools it calls): reads go to the
 * database and are remembered (each document's version, each query's page and whether more
 * follow); writes and explicit preconditions are staged, each in the scope of the call that made
 * it. When the mutation returns, {@link commit} applies what live scopes staged in one batch,
 * preceded by `assert` / `assertQuery` preconditions for everything read, so the writes apply
 * only if none of it changed meanwhile (otherwise `VERSION_CONFLICT`, and the runner runs the
 * mutation again).
 *
 * A mutation reads the database as it was before its own writes, so reading a document after
 * writing it (or querying where it wrote) is refused rather than answered with stale data.
 */
export class MutationSession {
  readonly #db: ToolDatabase;
  /** The top-level mutation's scope. */
  readonly root = new SessionScope(null);
  /** Version each document read had (`null`: did not exist), and the tool that read it. */
  readonly #reads = new Map<string, { version: number | null; tool: string }>();
  readonly #queries: Array<Tagged<Extract<BatchAssertOperation, { op: "assertQuery" }>>> = [];
  readonly #asserts: Array<Staged<BatchAssertOperation>> = [];
  /** Staged writes, with the document each touches. */
  readonly #writes: Array<Staged<BatchWriteOperation> & { path: string }> = [];
  /** Set once {@link commit} starts: nothing staged afterwards could apply. */
  #committing = false;

  /** `db` commits the batch (any of the session's tools' databases: each operation names its tool). */
  constructor(db: ToolDatabase) {
    this.#db = db;
  }

  /**
   * `ctx.db` of a tool taking part in this mutation: reads through `reader`, stages its writes as
   * `tool` in `scope` (the top-level mutation's by default).
   */
  view(reader: ToolDatabase, tool: string, scope: SessionScope = this.root): ToolDataAccess {
    return {
      get: (path) => this.#get(reader, tool, path),
      query: (request) => this.#query(reader, tool, request),
      batch: async (operations) => this.#stage(tool, scope, operations),
    };
  }

  /** Whether anything live is staged to commit (writes, or preconditions the tools asked for). */
  get hasStaged(): boolean {
    return this.#liveWrites().length > 0 || this.#asserts.some((a) => a.scope.live);
  }

  /** The batch {@link commit} sends: the preconditions, then the live writes in the order they were made. */
  operations(): { operations: BatchOperation[]; actingTools: string[] } {
    const reads: Array<Tagged<BatchAssertOperation>> = [...this.#reads].map(([path, { version, tool }]) => ({
      op: { op: "assert", path, version },
      tool,
    }));
    const all: Array<Tagged<BatchOperation>> = [
      ...reads,
      ...this.#queries,
      ...this.#asserts.filter((a) => a.scope.live),
      ...this.#liveWrites(),
    ];
    return { operations: all.map((t) => t.op), actingTools: all.map((t) => t.tool) };
  }

  /**
   * Apply what live scopes staged if nothing read has changed and every explicit precondition
   * holds (`VERSION_CONFLICT` otherwise). A mutation that staged nothing has nothing to commit.
   * Refused (nothing applies) while a call inside the mutation is still running: committing what
   * it staged so far could apply half of it.
   */
  async commit(): Promise<void> {
    this.#committing = true;
    if (this.root.runningCall()) {
      throw new FlamingoError("INVALID_QUERY", "The mutation returned while a tool it called was still running, so none of its writes apply.", {
        hint: "Await every ctx.tools.call() (with Promise.allSettled rather than Promise.all, to wait for each call even when one fails) before the mutation returns.",
      });
    }
    if (!this.hasStaged) return;
    const { operations, actingTools } = this.operations();
    const preconditions = operations.length - this.#liveWrites().length;
    if (preconditions > MAX_BATCH_ASSERTS) {
      throw new FlamingoError(
        "INVALID_QUERY",
        `A mutation that writes may read at most ${MAX_BATCH_ASSERTS} documents and queries (this one read ${preconditions}).`,
        { hint: "Read less in one mutation (query narrower pages, or fetch what you need in one query), or split the work across calls." },
      );
    }
    await this.#db.batch(operations, { actingTools });
  }

  #liveWrites(): Array<Staged<BatchWriteOperation> & { path: string }> {
    return this.#writes.filter((w) => w.scope.live);
  }

  #written(): string[] {
    return this.#liveWrites().map((w) => w.path);
  }

  async #get(reader: ToolDatabase, tool: string, path: string): Promise<RecordEnvelope | null> {
    const docPath = parseDocumentPath(path).documentPath;
    if (this.#written().includes(docPath)) throw readAfterWrite(`read '${docPath}' after writing it`);
    const record = await reader.get(docPath);
    const version = record?.version ?? null;
    const seen = this.#reads.get(docPath);
    if (seen && seen.version !== version) {
      throw new FlamingoError("VERSION_CONFLICT", `'${docPath}' changed while the mutation was running.`, {
        details: { path: docPath },
      });
    }
    if (!seen) this.#reads.set(docPath, { version, tool });
    return record;
  }

  async #query(reader: ToolDatabase, tool: string, request: QueryRequest): Promise<QueryResponse> {
    const scope = queryScopeOf(request);
    const overlapping = this.#written().find((docPath) => queryScopeCoversDocument(scope, docPath));
    if (overlapping) throw readAfterWrite(`query '${request.collection}' after writing '${overlapping}' there`);
    const response = await reader.query(request);
    this.#queries.push({
      op: {
        op: "assertQuery",
        query: request,
        records: response.records.map((r) => ({ path: r.path, version: r.version })),
        // Whether more matches follow the page is part of what the tool saw.
        nextCursor: response.nextCursor,
      },
      tool,
    });
    return response;
  }

  /** Stage `operations` all or nothing: one that cannot be staged leaves the session as it was. */
  #stage(tool: string, scope: SessionScope, operations: BatchOperation[]): unknown[] {
    if (this.#committing) {
      throw new FlamingoError("INVALID_QUERY", `Tool '${tool}' wrote after its mutation finished: nothing it writes now can apply.`, {
        hint: "Await every ctx call (and every ctx.tools.call) before the mutation returns.",
      });
    }
    if (!scope.live) {
      throw new FlamingoError("INVALID_QUERY", `Tool '${tool}' is part of a tool call that failed: its writes are discarded.`, {
        hint: "Await nested ctx.tools.call()s before the calling tool fails or returns.",
      });
    }
    const staged = operations.map((op) => stagedOperation(op));
    for (const entry of staged) {
      if (entry.kind === "assert") this.#asserts.push({ op: entry.op, tool, scope });
      else this.#writes.push({ op: entry.op, path: entry.path, tool, scope });
    }
    return staged.map((entry) => entry.result);
  }
}

/** How one operation is staged (normalized paths, the id a create gets), computed without staging it. */
function stagedOperation(
  op: BatchOperation,
):
  | { kind: "assert"; op: BatchAssertOperation; result: unknown }
  | { kind: "write"; op: BatchWriteOperation; path: string; result: unknown } {
  if (isBatchAssertOperation(op)) return { kind: "assert", op, result: assertedBatchResult(op) };
  assertToolWritable(op);
  if (op.op === "create") {
    const collection = parseCollectionPath(op.collection).collectionPath;
    const id = op.id ?? createId("record");
    const path = parseDocumentPath(`${collection}/${id}`).documentPath;
    return { kind: "write", op: { ...op, collection, id }, path, result: { pending: true, op: "create", id, path } };
  }
  const path = parseDocumentPath(op.path).documentPath;
  return { kind: "write", op: { ...op, path }, path, result: { pending: true, op: op.op, path } };
}

function readAfterWrite(what: string): FlamingoError {
  return new FlamingoError("INVALID_QUERY", `A mutation cannot ${what}: its writes apply only once it returns.`, {
    hint: "In a mutation, read everything first, then write (compute new values from what you read; use $inc and the other operators for counters).",
  });
}
