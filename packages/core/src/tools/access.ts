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
 * One top-level `mutation` call (with the query and mutation tools it calls): reads go to the
 * database and are remembered (each document's version, each query's page); writes are staged.
 * When the mutation returns, {@link commit} applies every staged write in one batch, preceded by
 * `assert` / `assertQuery` preconditions for everything read, so the writes apply only if none of
 * it changed meanwhile (otherwise `VERSION_CONFLICT`, and the runner runs the mutation again).
 *
 * A mutation reads the database as it was before its own writes, so reading a document after
 * writing it (or querying where it wrote) is refused rather than answered with stale data.
 */
export class MutationSession {
  readonly #db: ToolDatabase;
  /** Version each document read had (`null`: did not exist), and the tool that read it. */
  readonly #reads = new Map<string, { version: number | null; tool: string }>();
  readonly #queries: Array<Tagged<Extract<BatchAssertOperation, { op: "assertQuery" }>>> = [];
  readonly #asserts: Array<Tagged<BatchAssertOperation>> = [];
  readonly #writes: Array<Tagged<BatchWriteOperation>> = [];
  /** Documents the staged writes touch. */
  readonly #written = new Set<string>();

  /** `db` commits the batch (any of the session's tools' databases: each operation names its tool). */
  constructor(db: ToolDatabase) {
    this.#db = db;
  }

  /** `ctx.db` of a tool taking part in this mutation: reads through `reader`, stages its writes as `tool`. */
  view(reader: ToolDatabase, tool: string): ToolDataAccess {
    return {
      get: (path) => this.#get(reader, tool, path),
      query: (request) => this.#query(reader, tool, request),
      batch: async (operations) => operations.map((op) => this.#stage(tool, op)),
    };
  }

  /** Whether any write is staged. */
  get hasWrites(): boolean {
    return this.#writes.length > 0;
  }

  /** The batch {@link commit} sends: the preconditions, then the writes in the order they were made. */
  operations(): { operations: BatchOperation[]; actingTools: string[] } {
    const reads: Array<Tagged<BatchAssertOperation>> = [...this.#reads].map(([path, { version, tool }]) => ({
      op: { op: "assert", path, version },
      tool,
    }));
    const all: Array<Tagged<BatchOperation>> = [...reads, ...this.#queries, ...this.#asserts, ...this.#writes];
    return { operations: all.map((t) => t.op), actingTools: all.map((t) => t.tool) };
  }

  /** Apply the staged writes if nothing read has changed (`VERSION_CONFLICT` otherwise). */
  async commit(): Promise<void> {
    if (!this.hasWrites) return;
    const { operations, actingTools } = this.operations();
    const preconditions = operations.length - this.#writes.length;
    if (preconditions > MAX_BATCH_ASSERTS) {
      throw new FlamingoError(
        "INVALID_QUERY",
        `A mutation that writes may read at most ${MAX_BATCH_ASSERTS} documents and queries (this one read ${preconditions}).`,
        { hint: "Read less in one mutation (query narrower pages, or fetch what you need in one query), or split the work across calls." },
      );
    }
    await this.#db.batch(operations, { actingTools });
  }

  async #get(reader: ToolDatabase, tool: string, path: string): Promise<RecordEnvelope | null> {
    const docPath = parseDocumentPath(path).documentPath;
    if (this.#written.has(docPath)) throw readAfterWrite(`read '${docPath}' after writing it`);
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
    const overlapping = [...this.#written].find((docPath) => queryScopeCoversDocument(scope, docPath));
    if (overlapping) throw readAfterWrite(`query '${request.collection}' after writing '${overlapping}' there`);
    const response = await reader.query(request);
    this.#queries.push({
      op: {
        op: "assertQuery",
        query: request,
        records: response.records.map((r) => ({ path: r.path, version: r.version })),
      },
      tool,
    });
    return response;
  }

  #stage(tool: string, op: BatchOperation): unknown {
    if (isBatchAssertOperation(op)) {
      this.#asserts.push({ op, tool });
      return assertedBatchResult(op);
    }
    assertToolWritable(op);
    if (op.op === "create") {
      const collection = parseCollectionPath(op.collection).collectionPath;
      const id = op.id ?? createId("record");
      const path = parseDocumentPath(`${collection}/${id}`).documentPath;
      this.#writes.push({ op: { ...op, collection, id }, tool });
      this.#written.add(path);
      return { pending: true, op: "create", id, path };
    }
    const path = parseDocumentPath(op.path).documentPath;
    this.#writes.push({ op: { ...op, path }, tool });
    this.#written.add(path);
    return { pending: true, op: op.op, path };
  }
}

function readAfterWrite(what: string): FlamingoError {
  return new FlamingoError("INVALID_QUERY", `A mutation cannot ${what}: its writes apply only once it returns.`, {
    hint: "In a mutation, read everything first, then write (compute new values from what you read; use $inc and the other operators for counters).",
  });
}
