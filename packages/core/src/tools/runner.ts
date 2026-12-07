import {
  BatchOperationSchema,
  BatchOperationsSchema,
  checkToolValue,
  FlamingoError,
  MAX_TOOL_CALL_DEPTH,
  QueryRequestSchema,
  toFlamingoError,
  type AuthContext,
  type ErrorCode,
  type QueryResponse,
  type RecordEnvelope,
  type ToolCallResult,
  type ToolDefinition,
  type ToolKind,
  type ToolLogLine,
} from "@flamingo/protocol";
import type { z } from "zod";
import {
  DirectAccess,
  MutationSession,
  ReadOnlyAccess,
  type SessionScope,
  type ToolDataAccess,
  type ToolDatabase,
} from "./access.ts";
import {
  TOOL_CPU_LIMITS_MS,
  toolRunModuleSource,
  type ToolCaller,
  type ToolHost,
  type ToolModule,
  type ToolOutcome,
  type ToolRuntime,
  type ToolThrown,
} from "./runtime.ts";

/** What the runtime's database says about a call it allows (see {@link ToolEnvironment.prepareCall}). */
export interface ToolPlan {
  definition: ToolDefinition;
  /** Who is calling, as the database holds them now. */
  caller: ToolCaller;
  /** Whether the caller may see the tool's console output (database owners and developers). */
  showLogs: boolean;
}

/** One finished run of a tool (or of `tools_run` code), for the database log. */
export interface ToolRunRecord {
  /** The tool's name, `null` for `tools_run` code. */
  tool: string | null;
  kind: ToolKind;
  ok: boolean;
  durationMs: number;
  /** How many times the code ran (a mutation runs again when what it read changed). */
  attempts: number;
  logs: ToolLogLine[];
  droppedLogs: number;
  error?: { code: ErrorCode; message: string };
}

/** What a runtime provides the runner, for one database. */
export interface ToolEnvironment {
  runtime: ToolRuntime;
  /**
   * The tool `name` as `auth` may call it now: it exists and is not `internal` (unless `auth` is
   * a tool), `allow invoke` admits `auth`, its credential has the scope its kind needs, and quota
   * remains. Counts the call.
   */
  prepareCall(auth: AuthContext, name: string): Promise<ToolPlan>;
  /** The same for `tools_run` code (which acts like an action of no name). Counts the run. */
  prepareRun(auth: AuthContext): Promise<Omit<ToolPlan, "definition">>;
  /** The database as `auth` (with its `toolId`, so Security Rules see the running tool). */
  database(auth: AuthContext): ToolDatabase;
  /** Call an installed outside API (`flamingo:apis`) as `auth`. */
  fetch(auth: AuthContext, request: Request): Promise<Response>;
  /** Add a finished run to the database log (console output, failure). */
  record(auth: AuthContext, run: ToolRunRecord): Promise<void>;
}

/** How long one run of a tool may take (each attempt of a mutation). */
export const TOOL_TIMEOUTS_MS: Readonly<Record<ToolKind, number>> = {
  query: 10_000,
  mutation: 10_000,
  action: 60_000,
};
/** How many times a mutation runs before a conflict is reported to its caller. */
export const MAX_MUTATION_ATTEMPTS = 5;
/** Most tools one top-level call may call (at any depth). */
export const MAX_NESTED_TOOL_CALLS = 64;
/** Most outside API calls one top-level call may make. */
export const MAX_TOOL_FETCHES = 50;

/** The name `tools_run` code goes by in logs and errors. */
const RUN_LABEL = "tools_run";

/**
 * Runs database tools: validates input and output against the tool's schemas, gives the code the
 * access its kind allows (see `access.ts`), commits and retries mutations, enforces depth, call,
 * fetch and time limits, and logs every run. Runtime-agnostic: the sandbox and the database are
 * the {@link ToolEnvironment}'s.
 */
export class ToolRunner {
  private readonly env: ToolEnvironment;

  constructor(env: ToolEnvironment) {
    this.env = env;
  }

  /** Call the tool `name` as `auth`. */
  async call(auth: AuthContext, name: string, input: unknown): Promise<ToolCallResult> {
    const plan = await this.env.prepareCall(auth, name);
    const { result, logs } = await this.invoke(new ToolRequest(), auth, name, plan, input, 1, null);
    return plan.showLogs ? { result, logs } : { result };
  }

  /** Run `code` (the body of `async (input, ctx) => …`) as `auth`, like an action of no name. */
  async run(auth: AuthContext, code: string, input: Record<string, unknown> = {}): Promise<ToolCallResult> {
    const { caller, showLogs } = await this.env.prepareRun(auth);
    const plan: ToolPlan = {
      definition: {
        description: RUN_LABEL,
        kind: "action",
        input: { type: "object" },
        visibility: "public",
        source: toolRunModuleSource(code),
      },
      caller,
      showLogs,
    };
    const { result, logs } = await this.invoke(new ToolRequest(), auth, null, plan, input, 1, null);
    return showLogs ? { result, logs } : { result };
  }

  /** Called by a running tool's `ctx.tools.call()`. */
  async callNested(parent: ToolCall, name: unknown, input: unknown): Promise<unknown> {
    if (typeof name !== "string" || name.length === 0) {
      throw new FlamingoError("INVALID_QUERY", "ctx.tools.call() takes the tool's name as its first argument.");
    }
    if (parent.depth >= MAX_TOOL_CALL_DEPTH) {
      throw new FlamingoError("INVALID_QUERY", `Tools may call tools at most ${MAX_TOOL_CALL_DEPTH} deep ('${parent.label}' calling '${name}').`);
    }
    parent.request.countCall();
    const plan = await this.env.prepareCall(parent.auth, name);
    assertNestable(parent, name, plan.definition.kind);
    // Tools called inside a mutation (by it, or by the queries it calls) take part in its session:
    // their reads are checked and their writes applied when it commits. A failed call stages
    // nothing, even if its caller catches the error and goes on.
    const shared = parent.session ? { session: parent.session, scope: parent.scope!.child() } : null;
    try {
      const { result } = await this.invoke(parent.request, parent.auth, name, plan, input, parent.depth + 1, shared);
      shared?.scope.finish();
      return result;
    } catch (err) {
      shared?.scope.fail();
      throw err;
    }
  }

  /** Called by a running action's `ctx.fetch()`. */
  fetch(call: ToolCall, request: Request): Promise<Response> {
    call.request.countFetch();
    return this.env.fetch(call.auth, request);
  }

  /**
   * Run one tool: `auth` is its caller (with the calling tool's `toolId` when nested); `shared` is
   * the session of the mutation it takes part in, if any, with the scope of this call in it.
   */
  private async invoke(
    request: ToolRequest,
    auth: AuthContext,
    name: string | null,
    plan: ToolPlan,
    rawInput: unknown,
    depth: number,
    shared: { session: MutationSession; scope: SessionScope } | null,
  ): Promise<{ result: unknown; logs: ToolLogLine[] }> {
    const { definition } = plan;
    const label = name ?? RUN_LABEL;
    const toolAuth: AuthContext = { ...auth, toolId: name };
    const caller: ToolCaller = { ...plan.caller, tool: name };
    const started = Date.now();
    let attempts = 0;
    let outcome: ToolOutcome | null = null;
    try {
      const input = name === null ? rawInput : checkToolValue(name, "input", definition.input, rawInput ?? {});
      const module = await toolModule(name, definition);
      for (;;) {
        attempts += 1;
        const db = this.env.database(toolAuth);
        const owned = definition.kind === "mutation" && !shared ? new MutationSession(db) : null;
        const part = owned ? { session: owned, scope: owned.root } : shared;
        const call = new ToolCall(this, request, toolAuth, label, definition.kind, depth, accessFor(definition.kind, label, db, part), part);
        try {
          outcome = await withDeadline(this.env.runtime.run(module, input, caller, call), TOOL_TIMEOUTS_MS[definition.kind], label);
        } finally {
          call.close();
        }
        let result: unknown;
        try {
          if (!outcome.ok) throw toolFailure(label, outcome.thrown);
          // Check the result before committing: a mutation whose result is refused writes nothing.
          result =
            name !== null && definition.output ? checkToolValue(name, "output", definition.output, outcome.value) : outcome.value;
          if (owned) await owned.commit();
        } catch (err) {
          const error = toFlamingoError(err);
          // Something the mutation read changed (seen while it ran, or when it committed). It has
          // no side effects besides its staged writes, all discarded: run it again.
          if (owned && error.code === "VERSION_CONFLICT" && attempts < MAX_MUTATION_ATTEMPTS) {
            await sleep(retryDelayMs(attempts));
            continue;
          }
          throw error;
        }
        await this.record(toolAuth, { tool: name, kind: definition.kind, ok: true, started, attempts, outcome });
        return { result, logs: outcome.logs };
      }
    } catch (err) {
      const error = toFlamingoError(err);
      await this.record(toolAuth, { tool: name, kind: definition.kind, ok: false, started, attempts, outcome, error });
      throw withToolContext(error, label, plan.showLogs ? (outcome?.logs ?? []) : []);
    }
  }

  private async record(
    auth: AuthContext,
    run: { tool: string | null; kind: ToolKind; ok: boolean; started: number; attempts: number; outcome: ToolOutcome | null; error?: FlamingoError },
  ): Promise<void> {
    try {
      await this.env.record(auth, {
        tool: run.tool,
        kind: run.kind,
        ok: run.ok,
        durationMs: Date.now() - run.started,
        attempts: run.attempts,
        logs: run.outcome?.logs ?? [],
        droppedLogs: run.outcome?.droppedLogs ?? 0,
        ...(run.error ? { error: { code: run.error.code, message: run.error.message } } : {}),
      });
    } catch {
      // A log that cannot be written never changes the call's outcome.
    }
  }
}

/** Limits shared by one top-level call and every tool it calls. */
class ToolRequest {
  #calls = 0;
  #fetches = 0;

  countCall(): void {
    if (++this.#calls > MAX_NESTED_TOOL_CALLS) {
      throw new FlamingoError("INVALID_QUERY", `One tool call may call at most ${MAX_NESTED_TOOL_CALLS} other tools.`);
    }
  }

  countFetch(): void {
    if (++this.#fetches > MAX_TOOL_FETCHES) {
      throw new FlamingoError("INVALID_QUERY", `One tool call may call outside APIs at most ${MAX_TOOL_FETCHES} times.`);
    }
  }
}

/**
 * The {@link ToolHost} of one run: validates what the code passes, and stops working once the
 * run ends (code still running after it returned, or timed out, can no longer read or write).
 */
export class ToolCall implements ToolHost {
  #open = true;
  readonly #runner: ToolRunner;
  readonly #access: ToolDataAccess;
  readonly request: ToolRequest;
  /** The caller, with this tool as its `toolId`. */
  readonly auth: AuthContext;
  readonly label: string;
  readonly kind: ToolKind;
  readonly depth: number;
  /** The mutation session this run takes part in, if any, and its scope in it. */
  readonly part: { session: MutationSession; scope: SessionScope } | null;

  constructor(
    runner: ToolRunner,
    request: ToolRequest,
    auth: AuthContext,
    label: string,
    kind: ToolKind,
    depth: number,
    access: ToolDataAccess,
    part: { session: MutationSession; scope: SessionScope } | null,
  ) {
    this.#runner = runner;
    this.#access = access;
    this.request = request;
    this.auth = auth;
    this.label = label;
    this.kind = kind;
    this.depth = depth;
    this.part = part;
  }

  get session(): MutationSession | null {
    return this.part?.session ?? null;
  }

  get scope(): SessionScope | null {
    return this.part?.scope ?? null;
  }

  close(): void {
    this.#open = false;
  }

  async get(path: string): Promise<RecordEnvelope | null> {
    this.#assertOpen();
    if (typeof path !== "string" || path.length === 0) {
      throw new FlamingoError("INVALID_QUERY", "ctx.db.get() takes a document path.");
    }
    return this.#access.get(path);
  }

  async query(request: unknown): Promise<QueryResponse> {
    this.#assertOpen();
    return this.#access.query(parse(QueryRequestSchema, request, "ctx.db.query()"));
  }

  async create(collection: string, data: unknown, options?: unknown): Promise<unknown> {
    const id = optionOf(options, "id");
    return this.#one({ op: "create", collection, data, ...(id !== undefined ? { id } : {}) }, "ctx.db.create()");
  }

  async update(path: string, patch: unknown, options?: unknown): Promise<unknown> {
    const ifVersion = optionOf(options, "ifVersion");
    return this.#one({ op: "update", path, data: patch, ...(ifVersion !== undefined ? { ifVersion } : {}) }, "ctx.db.update()");
  }

  async delete(path: string, options?: unknown): Promise<unknown> {
    const ifVersion = optionOf(options, "ifVersion");
    return this.#one({ op: "delete", path, ...(ifVersion !== undefined ? { ifVersion } : {}) }, "ctx.db.delete()");
  }

  async batch(operations: unknown): Promise<unknown> {
    this.#assertOpen();
    return { results: await this.#access.batch(parse(BatchOperationsSchema, operations, "ctx.db.batch()")) };
  }

  async callTool(name: string, input: unknown): Promise<unknown> {
    this.#assertOpen();
    return this.#runner.callNested(this, name, input);
  }

  async fetch(request: Request): Promise<Response> {
    this.#assertOpen();
    if (this.kind !== "action") {
      throw new FlamingoError("FORBIDDEN_SCOPE", `Tool '${this.label}' is a ${this.kind}: it cannot call outside APIs.`, {
        hint: "Only actions call outside APIs (a mutation may run more than once, so it must have no other side effects). Declare the tool with kind 'action'.",
      });
    }
    return this.#runner.fetch(this, request);
  }

  async #one(raw: Record<string, unknown>, method: string): Promise<unknown> {
    this.#assertOpen();
    const [result] = await this.#access.batch([parse(BatchOperationSchema, raw, method)]);
    return result;
  }

  #assertOpen(): void {
    if (!this.#open) {
      throw new FlamingoError("INVALID_QUERY", `Tool '${this.label}' already finished: its ctx no longer works.`, {
        hint: "Await every ctx call before the tool returns.",
      });
    }
  }
}

/** What `ctx.db` is for a tool of `kind` (see `access.ts`). */
function accessFor(
  kind: ToolKind,
  label: string,
  db: ToolDatabase,
  part: { session: MutationSession; scope: SessionScope } | null,
): ToolDataAccess {
  switch (kind) {
    case "query":
      return new ReadOnlyAccess(part ? part.session.view(db, label, part.scope) : new DirectAccess(db), label);
    case "mutation":
      return part!.session.view(db, label, part!.scope);
    case "action":
      return new DirectAccess(db);
  }
}

/** Queries call only queries; mutations call queries and mutations (inside their own commit); actions call anything. */
function assertNestable(parent: ToolCall, child: string, kind: ToolKind): void {
  const allowed = parent.kind === "query" ? kind === "query" : parent.kind === "mutation" ? kind !== "action" : true;
  if (!allowed) {
    throw new FlamingoError("FORBIDDEN_SCOPE", `Tool '${parent.label}' is a ${parent.kind}: it cannot call the ${kind} '${child}'.`, {
      hint: "Queries call only queries; mutations call queries and mutations; actions call any tool.",
    });
  }
}

async function toolModule(name: string | null, definition: ToolDefinition): Promise<ToolModule> {
  const limits = { cpuMs: TOOL_CPU_LIMITS_MS[definition.kind] };
  if (name === null) return { key: null, source: definition.source, limits };
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([definition.source, limits])));
  const key = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return { key, source: definition.source, limits };
}

function parse<T extends z.ZodType>(schema: T, value: unknown, method: string): z.output<T> {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  throw new FlamingoError(
    "INVALID_QUERY",
    `Invalid arguments to ${method}${issue ? `: ${issue.path.join(".") || "(root)"}: ${issue.message}` : ""}.`,
    { details: { issues: parsed.error.issues.map((i: z.core.$ZodIssue) => ({ path: i.path.join("."), message: i.message })) } },
  );
}

function optionOf(options: unknown, key: string): unknown {
  return options !== null && typeof options === "object" ? (options as Record<string, unknown>)[key] : undefined;
}

/** The error a tool's code threw: a Flamingo error it let propagate, unchanged, or `TOOL_ERROR`. */
function toolFailure(label: string, thrown: ToolThrown): FlamingoError {
  if (thrown.error) return FlamingoError.fromBody(thrown.error);
  return new FlamingoError("TOOL_ERROR", `Tool '${label}' threw ${thrown.name}: ${thrown.message}`, {
    details: { tool: label, error: thrown.name, ...(thrown.stack ? { stack: thrown.stack } : {}) },
  });
}

/** `error`, naming the tool it came from (the innermost one) and, for owners and developers, its console output. */
function withToolContext(error: FlamingoError, label: string, logs: ToolLogLine[]): FlamingoError {
  if ("tool" in error.details && (logs.length === 0 || "logs" in error.details)) return error;
  return new FlamingoError(error.code, error.message, {
    details: {
      ...error.details,
      ...("tool" in error.details ? {} : { tool: label }),
      ...(logs.length > 0 && !("logs" in error.details) ? { logs } : {}),
    },
    hint: error.hint,
    retryable: error.retryable,
    status: error.status,
  });
}

async function withDeadline<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new FlamingoError("TOOL_TIMEOUT", `Tool '${label}' did not finish within ${ms} ms.`, { details: { tool: label, timeoutMs: ms } })),
      ms,
    );
  });
  // The run may still settle after the deadline: nobody awaits it then.
  promise.catch(() => {});
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Backoff before a mutation's next attempt: 20 ms doubling, with jitter, at most 640 ms. */
function retryDelayMs(attempt: number): number {
  const base = Math.min(640, 20 * 2 ** (attempt - 1));
  return base / 2 + Math.random() * (base / 2);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
