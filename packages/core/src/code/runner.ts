import {
  BatchOperationSchema,
  BatchRequestSchema,
  CALLER_BINDING_NAME,
  DATABASE_BINDING_NAME,
  ENV_TYPES,
  FlamingoError,
  QueryRequestSchema,
  RESERVED_BINDINGS_COLLECTION,
  toFlamingoError,
  type AuthContext,
  type BatchOperation,
  type BindingDefinition,
  type CodeCaller,
  type CodeExecuteResult,
  type CodeLogLine,
  type EnvEntryDescription,
  type EnvEntryInfo,
  type ErrorCode,
  type QueryRequest,
  type QueryResponse,
  type RecordEnvelope,
} from "@flamingo/protocol";
import type { z } from "zod";
import {
  CODE_CPU_LIMIT_MS,
  type BindingHost,
  type CodeHost,
  type CodeLogs,
  type CodeModule,
  type CodeOutcome,
  type CodeRuntime,
  type CodeThrown,
  type DatabaseHost,
  type InspectedModule,
  type OpenBinding,
} from "./runtime.ts";

/** How a binding reaches its database: trusted, with no Security Rules (its auth carries `bindingId`). */
export interface CodeDatabase {
  get(path: string): Promise<RecordEnvelope | null>;
  query(request: QueryRequest): Promise<QueryResponse>;
  /** Apply `operations` atomically. */
  batch(operations: BatchOperation[]): Promise<{ results: unknown[]; commitSeq?: number }>;
}

/** A stored binding. */
export interface StoredBinding {
  name: string;
  definition: BindingDefinition;
}

/** One finished run, for the database log: `code_execute` code, or one binding's instance. */
export interface CodeRunRecord {
  /** The binding whose instance ran (`null` for `code_execute` code). */
  binding: string | null;
  ok: boolean;
  durationMs: number;
  logs: CodeLogLine[];
  droppedLogs: number;
  error?: { code: ErrorCode; message: string };
}

/** What a runtime provides the runner, for one database. */
export interface CodeEnvironment {
  runtime: CodeRuntime;
  /** The stored bindings `auth` may use from `code_execute` code (`allow invoke`), whole. */
  listBindings(auth: AuthContext): Promise<StoredBinding[]>;
  /**
   * Authorize a `code_execute` run (scope, quota) and count it. Returns who it runs for, the
   * bindings its code may use (`allow invoke`) and every stored binding (what bindings may use:
   * they are trusted).
   */
  prepareExecution(auth: AuthContext): Promise<{ caller: CodeCaller; bindings: string[]; allBindings: string[] }>;
  /** Start binding `name` for a run of `auth`'s (quota) and count it: its definition. */
  prepareBinding(auth: AuthContext, name: string): Promise<StoredBinding>;
  /** The database as `auth`: with a `bindingId` (a binding's), no Security Rules apply. */
  database(auth: AuthContext): CodeDatabase;
  /** Call an installed outside API (`flamingo:apis`) for a binding. */
  fetch(auth: AuthContext, request: Request): Promise<Response>;
  /** Add a finished run to the database log (console output, failure). */
  record(auth: AuthContext, run: CodeRunRecord): Promise<void>;
}

/** How long one `code_execute` run may take, its bindings' work included. */
export const CODE_TIMEOUT_MS = 60_000;
/** Most outside API calls the bindings of one `code_execute` run may make. */
export const MAX_CODE_FETCHES = 50;
/** A binding's credential: like a service key, it reads and writes whatever its caller's credential allows. */
const BINDING_SCOPES = ["data:read", "data:write"];

/**
 * Runs `code_execute` code and the stored bindings it uses. Builds each run's `env` (the caller
 * and the bindings it may use), starts each binding's instance on first use (one per run, shared
 * by the code and the other bindings, trusted to reach the database with no Security Rules),
 * enforces the run's time and fetch limits, stops everything once the run ends, and logs. The
 * calls code makes on bindings, and on the objects they return, go straight to the binding's
 * sandbox. Runtime-agnostic: the sandbox and the database are the {@link CodeEnvironment}'s.
 */
export class CodeRunner {
  readonly #env: CodeEnvironment;

  constructor(env: CodeEnvironment) {
    this.#env = env;
  }

  /** Run `source` (`export default async function (env) { ... }`) for `auth`. */
  async execute(auth: AuthContext, source: string): Promise<CodeExecuteResult> {
    const { caller, bindings, allBindings } = await this.#env.prepareExecution(auth);
    // Whoever calls is never a binding: only a run's own bindings are.
    const runAuth: AuthContext = { ...auth, bindingId: null };
    const execution = new Execution(this.#env, runAuth, caller, allBindings);
    const host = new CodeRunHost(execution, bindings);
    const started = Date.now();
    let outcome: CodeOutcome | null = null;
    try {
      try {
        outcome = await withDeadline(this.#env.runtime.execute({ key: null, source, cpuMs: CODE_CPU_LIMIT_MS }, host), CODE_TIMEOUT_MS);
      } finally {
        await execution.close();
      }
      if (!outcome.ok) throw codeFailure(null, outcome.thrown);
      await record(this.#env, runAuth, { binding: null, ok: true, durationMs: Date.now() - started, ...logsOf(outcome) });
      return { result: outcome.value, logs: outcome.logs, ...(outcome.droppedLogs > 0 ? { droppedLogs: outcome.droppedLogs } : {}) };
    } catch (err) {
      const error = toFlamingoError(err);
      await record(this.#env, runAuth, {
        binding: null,
        ok: false,
        durationMs: Date.now() - started,
        ...logsOf(outcome),
        error: { code: error.code, message: error.message },
      });
      // The caller's own code: its console output belongs in the error. Bindings' stay in the log.
      throw withDetails(error, outcome?.logs.length ? { logs: outcome.logs } : {});
    }
  }

  /**
   * What `code_execute` code's `env` holds for `auth` (`CALLER` and the stored bindings), or one
   * entry in full (TypeScript declarations included). `DB` is not in that `env`, only in bindings'
   * (`this.env.DB`); describing it gives its declarations, for whoever writes bindings.
   */
  async describe(auth: AuthContext, name?: string): Promise<EnvEntryInfo[] | EnvEntryDescription> {
    const database: EnvEntryDescription = {
      name: DATABASE_BINDING_NAME,
      kind: "database",
      description:
        "Only inside stored bindings (this.env.DB): the database with no Security Rules (bindings are trusted server code that decides what this.env.CALLER may do): get, query, create, update, delete and batch. code_execute code reaches data only through bindings.",
    };
    const caller: EnvEntryDescription = {
      name: CALLER_BINDING_NAME,
      kind: "caller",
      description: "Who the code runs for (read only): uid, principalType, name, roles, agent and session.",
    };
    const bindings = await this.#env.listBindings(auth);
    if (name === undefined) {
      const entries = await Promise.all(bindings.map((b) => this.#bindingInfo(b)));
      return [caller, ...entries];
    }
    if (name === DATABASE_BINDING_NAME || name === CALLER_BINDING_NAME) {
      return { ...(name === DATABASE_BINDING_NAME ? database : caller), types: ENV_TYPES };
    }
    const binding = bindings.find((b) => b.name === name);
    if (!binding) throw notInEnv(name);
    const inspected = await this.#env.runtime.inspect(await bindingModule(binding.definition.source));
    // The source, if Security Rules let the caller read the binding's document (as the caller, not a binding).
    const readable = await this.#env
      .database({ ...auth, bindingId: null })
      .get(`${RESERVED_BINDINGS_COLLECTION}/${name}`)
      .then(
        () => true,
        () => false,
      );
    return {
      ...bindingInfo(binding, inspected),
      ...("types" in inspected ? { types: inspected.types } : {}),
      ...(readable ? { source: binding.definition.source } : {}),
    };
  }

  async #bindingInfo(binding: StoredBinding): Promise<EnvEntryInfo> {
    return bindingInfo(binding, await this.#env.runtime.inspect(await bindingModule(binding.definition.source)));
  }
}

/** One started binding instance of a run. */
interface Started {
  name: string;
  auth: AuthContext;
  started: number;
  binding: OpenBinding;
}

/**
 * One `code_execute` run and everything it starts: the binding instances (one per binding, started
 * on first use), the fetch budget, and the end, after which nothing of the run works.
 */
class Execution {
  readonly caller: CodeCaller;
  readonly allBindings: readonly string[];
  readonly #env: CodeEnvironment;
  readonly #auth: AuthContext;
  readonly #instances = new Map<string, Promise<unknown>>();
  readonly #started: Started[] = [];
  #fetches = 0;
  #open = true;

  constructor(env: CodeEnvironment, auth: AuthContext, caller: CodeCaller, allBindings: readonly string[]) {
    this.#env = env;
    this.#auth = auth;
    this.caller = caller;
    this.allBindings = allBindings;
  }

  /** Binding `name`'s instance, for a host whose `env` holds `available`. */
  async binding(name: unknown, available: readonly string[]): Promise<unknown> {
    this.assertOpen();
    if (typeof name !== "string" || !available.includes(name)) throw notInEnv(String(name));
    let instance = this.#instances.get(name);
    if (!instance) {
      instance = this.#start(name);
      this.#instances.set(name, instance);
    }
    return instance;
  }

  async #start(name: string): Promise<unknown> {
    const stored = await this.#env.prepareBinding(this.#auth, name);
    const auth: AuthContext = { ...this.#auth, bindingId: name, scopes: BINDING_SCOPES };
    const host = new BindingRunHost(this, this.#env, auth);
    const started = Date.now();
    const opened = await this.#env.runtime.open(await bindingModule(stored.definition.source), host);
    if (!opened.ok) {
      const error = withDetails(codeFailure(name, opened.thrown), { binding: name });
      await record(this.#env, auth, { binding: name, ok: false, durationMs: Date.now() - started, ...logsOf(opened), error: { code: error.code, message: error.message } });
      throw error;
    }
    if (!this.#open) {
      // The run ended while the binding started: nobody will use it.
      await finish(this.#env, { name, auth, started, binding: opened.binding });
      this.assertOpen();
    }
    this.#started.push({ name, auth, started, binding: opened.binding });
    return opened.binding.instance;
  }

  countFetch(): void {
    if (++this.#fetches > MAX_CODE_FETCHES) {
      throw new FlamingoError("INVALID_QUERY", `The bindings of one code_execute run may call outside APIs at most ${MAX_CODE_FETCHES} times.`);
    }
  }

  assertOpen(): void {
    if (!this.#open) {
      throw new FlamingoError("INVALID_QUERY", "This run already finished: its env no longer works.", {
        hint: "Await every env call before the code returns.",
      });
    }
  }

  /** End the run: stop every binding instance it started and log each one's console output. */
  async close(): Promise<void> {
    this.#open = false;
    await Promise.all(this.#started.splice(0).map((started) => finish(this.#env, started)));
  }
}

/** Stop a binding instance and log it. */
async function finish(env: CodeEnvironment, { name, auth, started, binding }: Started): Promise<void> {
  let logs: CodeLogs = { logs: [], droppedLogs: 0 };
  try {
    logs = await binding.close();
  } catch {
    // An instance that cannot say what it logged is still stopped.
  }
  await record(env, auth, { binding: name, ok: true, durationMs: Date.now() - started, ...logs });
}

/** The {@link CodeHost} of `code_execute` code: the caller, and the bindings it may use. */
class CodeRunHost implements CodeHost {
  readonly caller: CodeCaller;
  readonly bindings: readonly string[];
  protected readonly execution: Execution;

  constructor(execution: Execution, bindings: readonly string[]) {
    this.execution = execution;
    this.caller = execution.caller;
    this.bindings = bindings;
  }

  binding(name: string): Promise<unknown> {
    return this.execution.binding(name, this.bindings);
  }
}

/** The {@link BindingHost} of a binding instance: every binding, the database with no rules, and outside APIs. */
class BindingRunHost extends CodeRunHost implements BindingHost {
  readonly db: DatabaseHost;
  readonly #env: CodeEnvironment;
  readonly #auth: AuthContext;

  constructor(execution: Execution, env: CodeEnvironment, auth: AuthContext) {
    super(execution, execution.allBindings);
    this.#env = env;
    this.#auth = auth;
    this.db = new DatabaseBinding(env.database(auth), () => execution.assertOpen());
  }

  async fetch(request: Request): Promise<Response> {
    this.execution.assertOpen();
    this.execution.countFetch();
    return this.#env.fetch(this.#auth, request);
  }
}

/** `env.DB`: validates what code passes; works only while its run does. */
class DatabaseBinding implements DatabaseHost {
  readonly #db: CodeDatabase;
  readonly #assertOpen: () => void;

  constructor(db: CodeDatabase, assertOpen: () => void) {
    this.#db = db;
    this.#assertOpen = assertOpen;
  }

  async get(path: unknown): Promise<RecordEnvelope | null> {
    this.#assertOpen();
    if (typeof path !== "string" || path.length === 0) throw new FlamingoError("INVALID_QUERY", "env.DB.get() takes a document path.");
    return this.#db.get(path);
  }

  async query(request: unknown): Promise<QueryResponse> {
    this.#assertOpen();
    return this.#db.query(parse(QueryRequestSchema, request, "env.DB.query()"));
  }

  async create(collection: unknown, data: unknown, options?: unknown): Promise<unknown> {
    const id = optionOf(options, "id");
    return this.#one({ op: "create", collection, data, ...(id !== undefined ? { id } : {}) }, "env.DB.create()");
  }

  async update(path: unknown, patch: unknown, options?: unknown): Promise<unknown> {
    const ifVersion = optionOf(options, "ifVersion");
    return this.#one({ op: "update", path, data: patch, ...(ifVersion !== undefined ? { ifVersion } : {}) }, "env.DB.update()");
  }

  async delete(path: unknown, options?: unknown): Promise<unknown> {
    const ifVersion = optionOf(options, "ifVersion");
    return this.#one({ op: "delete", path, ...(ifVersion !== undefined ? { ifVersion } : {}) }, "env.DB.delete()");
  }

  async batch(operations: unknown): Promise<unknown> {
    this.#assertOpen();
    const { operations: ops } = parse(BatchRequestSchema, { operations }, "env.DB.batch()");
    const { results } = await this.#db.batch(ops);
    return { results };
  }

  async #one(raw: Record<string, unknown>, method: string): Promise<unknown> {
    this.#assertOpen();
    const { results } = await this.#db.batch([parse(BatchOperationSchema, raw, method)]);
    return results[0];
  }
}

async function record(env: CodeEnvironment, auth: AuthContext, run: CodeRunRecord): Promise<void> {
  try {
    await env.record(auth, run);
  } catch {
    // A log that cannot be written never changes the run's outcome.
  }
}

function logsOf(outcome: CodeLogs | null): CodeLogs {
  return { logs: outcome?.logs ?? [], droppedLogs: outcome?.droppedLogs ?? 0 };
}

/** A stored binding's module (`source`): keyed by its source and limits, so a runtime reuses what it compiled and loaded. */
export async function bindingModule(source: string): Promise<CodeModule> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([source, CODE_CPU_LIMIT_MS])));
  const key = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return { key, source, cpuMs: CODE_CPU_LIMIT_MS };
}

function bindingInfo(binding: StoredBinding, inspected: InspectedModule | { thrown: CodeThrown }): EnvEntryInfo {
  return {
    name: binding.name,
    kind: "binding",
    description: binding.definition.description,
    ...("methods" in inspected ? { methods: inspected.methods } : {}),
  };
}

function notInEnv(name: string): FlamingoError {
  return new FlamingoError("NOT_FOUND", `env has no binding '${name}'.`, {
    details: { binding: name },
    hint: "List what env holds with code_describe({ databaseId }); a binding is there only if `allow invoke` admits you.",
  });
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

/** The error code threw: a Flamingo error it let propagate, unchanged, or `CODE_ERROR`. */
function codeFailure(binding: string | null, thrown: CodeThrown): FlamingoError {
  if (thrown.error) return FlamingoError.fromBody(thrown.error);
  const where = binding ? `Starting env.${binding}` : "The code";
  return new FlamingoError("CODE_ERROR", `${where} threw ${thrown.name}: ${thrown.message}`, {
    details: { error: thrown.name, ...(thrown.stack ? { stack: thrown.stack } : {}) },
  });
}

/** `error` with `details` added (never replacing what it already says). */
function withDetails(error: FlamingoError, details: Record<string, unknown>): FlamingoError {
  const added = Object.entries(details).filter(([key]) => !(key in error.details));
  if (added.length === 0) return error;
  return new FlamingoError(error.code, error.message, {
    details: { ...error.details, ...Object.fromEntries(added) },
    hint: error.hint,
    retryable: error.retryable,
    status: error.status,
  });
}

async function withDeadline<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new FlamingoError("CODE_TIMEOUT", `code_execute did not finish within ${ms} ms.`, { details: { timeoutMs: ms } })),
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
