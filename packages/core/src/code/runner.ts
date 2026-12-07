import {
  BatchOperationSchema,
  BatchRequestSchema,
  CALLER_BINDING_NAME,
  DATABASE_BINDING_NAME,
  ENV_TYPES,
  FlamingoError,
  hasScope,
  MAX_BINDING_CALL_DEPTH,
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
  type CodeModule,
  type CodeOutcome,
  type CodeRuntime,
  type CodeThrown,
  type DatabaseHost,
} from "./runtime.ts";

/** How code reaches its database, as one caller (with the running binding stamped on its auth). */
export interface CodeDatabase {
  get(path: string): Promise<RecordEnvelope | null>;
  query(request: QueryRequest): Promise<QueryResponse>;
  /** Apply `operations` atomically. */
  batch(operations: BatchOperation[]): Promise<{ results: unknown[]; commitSeq?: number }>;
}

/** A stored binding as the caller may use it. */
export interface StoredBinding {
  name: string;
  definition: BindingDefinition;
}

/** One finished run, for the database log. */
export interface CodeRunRecord {
  /** The binding that ran (`null` for `code_execute` code). */
  binding: string | null;
  method: string | null;
  ok: boolean;
  durationMs: number;
  logs: CodeLogLine[];
  droppedLogs: number;
  error?: { code: ErrorCode; message: string };
}

/** What a runtime provides the runner, for one database. */
export interface CodeEnvironment {
  runtime: CodeRuntime;
  /** The stored bindings `auth` may use (`allow invoke`), whole. */
  listBindings(auth: AuthContext): Promise<StoredBinding[]>;
  /** Authorize a `code_execute` run (scope, quota) and count it; returns its `env`'s bindings and caller. */
  prepareExecution(auth: AuthContext): Promise<{ bindings: StoredBinding[]; caller: CodeCaller }>;
  /** Authorize one call of binding `name` as `auth` (`allow invoke`, quota) and count it. */
  prepareBindingCall(auth: AuthContext, name: string): Promise<StoredBinding>;
  /** The database as `auth` (with its `bindingId`, so Security Rules see the running binding). */
  database(auth: AuthContext): CodeDatabase;
  /** Call an installed outside API (`flamingo:apis`) as `auth`. */
  fetch(auth: AuthContext, request: Request): Promise<Response>;
  /** Add a finished run to the database log (console output, failure). */
  record(auth: AuthContext, run: CodeRunRecord): Promise<void>;
}

/** How long one run may take: `code_execute` code, or one binding call. */
export const CODE_TIMEOUT_MS = 60_000;
/** Most binding calls one `code_execute` run may make (at any depth). */
export const MAX_BINDING_CALLS = 64;
/** Most outside API calls one `code_execute` run may make. */
export const MAX_CODE_FETCHES = 50;

const EXECUTE_LABEL = "code_execute";

/**
 * Runs `code_execute` code and the stored bindings it calls: builds each run's `env` (`DB` plus
 * the bindings the caller may use), routes `env.NAME.method()` to the binding's own isolate as
 * the caller with the binding stamped on its auth, enforces depth, call, fetch and time limits,
 * stops a run's `env` working once it ends, and logs every run. Runtime-agnostic: the sandbox and
 * the database are the {@link CodeEnvironment}'s.
 */
export class CodeRunner {
  readonly #env: CodeEnvironment;

  constructor(env: CodeEnvironment) {
    this.#env = env;
  }

  /** Run `source` (`export default async function (env) { ... }`) as `auth`. */
  async execute(auth: AuthContext, source: string): Promise<CodeExecuteResult> {
    const { bindings, caller } = await this.#env.prepareExecution(auth);
    const execution = new Execution(bindings.map((b) => b.name), caller);
    const runAuth: AuthContext = { ...auth, bindingId: null };
    const host = new CodeRunHost(this, execution, runAuth, 0);
    const { outcome } = await this.#run(host, runAuth, null, null, () =>
      this.#env.runtime.execute({ key: null, source, cpuMs: CODE_CPU_LIMIT_MS }, host),
    );
    return { result: outcome.value, logs: outcome.logs, ...(outcome.droppedLogs > 0 ? { droppedLogs: outcome.droppedLogs } : {}) };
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
        "Only inside stored bindings (this.env.DB): the database as the caller, get, query, create, update, delete and batch, every call checked by Security Rules. code_execute code reaches data only through bindings.",
    };
    const caller: EnvEntryDescription = {
      name: CALLER_BINDING_NAME,
      kind: "caller",
      description: "Who the code acts as (read only): uid, principalType, name, roles, agent, session, and the running binding.",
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
    const info = await this.#bindingInfo(binding);
    // The source, if Security Rules let the caller read the binding's document.
    const readable = await this.#env
      .database(auth)
      .get(`${RESERVED_BINDINGS_COLLECTION}/${name}`)
      .then(
        () => true,
        () => false,
      );
    return {
      ...info,
      ...(binding.definition.types ? { types: binding.definition.types } : {}),
      ...(readable ? { source: binding.definition.source } : {}),
    };
  }

  async #bindingInfo(binding: StoredBinding): Promise<EnvEntryInfo> {
    const inspected = await this.#env.runtime.inspect(await bindingModule(binding));
    return {
      name: binding.name,
      kind: "binding",
      description: binding.definition.description,
      ...("methods" in inspected ? { methods: inspected.methods } : {}),
    };
  }

  /** `env.NAME.method(...args)`, from a run at `depth` acting as `auth`. */
  async callBinding(execution: Execution, auth: AuthContext, depth: number, name: unknown, method: unknown, args: unknown): Promise<unknown> {
    if (typeof name !== "string" || !execution.bindings.includes(name)) throw notInEnv(String(name));
    if (typeof method !== "string" || !/^[A-Za-z_$][\w$]*$/.test(method) || method === "constructor") {
      throw new FlamingoError("INVALID_QUERY", `'${String(method)}' is not a method of env.${name}.`);
    }
    if (!Array.isArray(args)) throw new FlamingoError("INVALID_QUERY", `env.${name}.${method}() takes its arguments as a list.`);
    if (depth >= MAX_BINDING_CALL_DEPTH) {
      throw new FlamingoError("INVALID_QUERY", `Bindings may call bindings at most ${MAX_BINDING_CALL_DEPTH} deep (calling env.${name}.${method}).`);
    }
    execution.countCall();
    // `allow invoke` sees whoever calls: the code's caller, with the calling binding stamped.
    const binding = await this.#env.prepareBindingCall(auth, name);
    const module = await bindingModule(binding);
    const bindingAuth: AuthContext = { ...auth, bindingId: name };
    const host = new BindingRunHost(this, this.#env, execution, bindingAuth, depth + 1);
    const { outcome } = await this.#run(host, bindingAuth, name, method, () => this.#env.runtime.invoke(module, method, args, host));
    return outcome.value;
  }

  /** One run on `host` (closed when it ends), logged; throws what the code threw. */
  async #run(
    host: CodeRunHost,
    auth: AuthContext,
    binding: string | null,
    method: string | null,
    start: () => Promise<CodeOutcome>,
  ): Promise<{ outcome: CodeOutcome & { ok: true } }> {
    const started = Date.now();
    let outcome: CodeOutcome | null = null;
    try {
      try {
        outcome = await withDeadline(start(), CODE_TIMEOUT_MS, binding, method);
      } finally {
        host.close();
      }
      if (!outcome.ok) throw codeFailure(binding, method, outcome.thrown);
      await this.#record(auth, { binding, method, ok: true, durationMs: Date.now() - started, logs: outcome.logs, droppedLogs: outcome.droppedLogs });
      return { outcome };
    } catch (err) {
      const error = toFlamingoError(err);
      await this.#record(auth, {
        binding,
        method,
        ok: false,
        durationMs: Date.now() - started,
        logs: outcome?.logs ?? [],
        droppedLogs: outcome?.droppedLogs ?? 0,
        error: { code: error.code, message: error.message },
      });
      // The caller's own code: its console output belongs in the error. A binding's stays in the log.
      throw withContext(error, binding, method, binding === null ? (outcome?.logs ?? []) : []);
    }
  }

  async #record(auth: AuthContext, run: CodeRunRecord): Promise<void> {
    try {
      await this.#env.record(auth, run);
    } catch {
      // A log that cannot be written never changes the run's outcome.
    }
  }
}

/** What one `code_execute` run and every binding call inside it share: their env's bindings, their caller, and limits. */
class Execution {
  readonly bindings: readonly string[];
  readonly caller: CodeCaller;
  #calls = 0;
  #fetches = 0;

  constructor(bindings: readonly string[], caller: CodeCaller) {
    this.bindings = bindings;
    this.caller = caller;
  }

  countCall(): void {
    if (++this.#calls > MAX_BINDING_CALLS) {
      throw new FlamingoError("INVALID_QUERY", `One code_execute run may make at most ${MAX_BINDING_CALLS} binding calls.`);
    }
  }

  countFetch(): void {
    if (++this.#fetches > MAX_CODE_FETCHES) {
      throw new FlamingoError("INVALID_QUERY", `One code_execute run may call outside APIs at most ${MAX_CODE_FETCHES} times.`);
    }
  }
}

/** The {@link CodeHost} of one run of `code_execute` code: the caller and the bindings, as the run's caller. */
class CodeRunHost implements CodeHost {
  readonly caller: CodeCaller;
  readonly bindings: readonly string[];
  protected readonly execution: Execution;
  protected readonly auth: AuthContext;
  readonly #runner: CodeRunner;
  readonly #depth: number;
  #open = true;

  constructor(runner: CodeRunner, execution: Execution, auth: AuthContext, depth: number) {
    this.#runner = runner;
    this.execution = execution;
    this.auth = auth;
    this.#depth = depth;
    this.bindings = execution.bindings;
    this.caller = { ...execution.caller, binding: auth.bindingId ?? null };
  }

  close(): void {
    this.#open = false;
  }

  async callBinding(name: string, method: string, args: unknown[]): Promise<unknown> {
    this.assertOpen();
    return this.#runner.callBinding(this.execution, this.auth, this.#depth, name, method, args);
  }

  protected assertOpen(): void {
    if (!this.#open) {
      throw new FlamingoError("INVALID_QUERY", "This run already finished: its env no longer works.", {
        hint: "Await every env call before the code returns.",
      });
    }
  }
}

/** The {@link BindingHost} of one binding call: adds the database and outside APIs, as the caller with the binding stamped. */
class BindingRunHost extends CodeRunHost implements BindingHost {
  readonly db: DatabaseHost;
  readonly #env: CodeEnvironment;

  constructor(runner: CodeRunner, env: CodeEnvironment, execution: Execution, auth: AuthContext, depth: number) {
    super(runner, execution, auth, depth);
    this.#env = env;
    this.db = new DatabaseBinding(env.database(auth), auth, () => this.assertOpen());
  }

  async fetch(request: Request): Promise<Response> {
    this.assertOpen();
    requireScope(this.auth, "data:write", "call outside APIs");
    this.execution.countFetch();
    return this.#env.fetch(this.auth, request);
  }
}

/** `env.DB`: validates what code passes and checks the credential's scopes before each call. */
class DatabaseBinding implements DatabaseHost {
  readonly #db: CodeDatabase;
  readonly #auth: AuthContext;
  readonly #assertOpen: () => void;

  constructor(db: CodeDatabase, auth: AuthContext, assertOpen: () => void) {
    this.#db = db;
    this.#auth = auth;
    this.#assertOpen = assertOpen;
  }

  async get(path: unknown): Promise<RecordEnvelope | null> {
    this.#ready("data:read", "read");
    if (typeof path !== "string" || path.length === 0) throw new FlamingoError("INVALID_QUERY", "env.DB.get() takes a document path.");
    return this.#db.get(path);
  }

  async query(request: unknown): Promise<QueryResponse> {
    this.#ready("data:read", "read");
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
    this.#ready("data:write", "write");
    const { operations: ops } = parse(BatchRequestSchema, { operations }, "env.DB.batch()");
    const { results } = await this.#db.batch(ops);
    return { results };
  }

  async #one(raw: Record<string, unknown>, method: string): Promise<unknown> {
    this.#ready("data:write", "write");
    const { results } = await this.#db.batch([parse(BatchOperationSchema, raw, method)]);
    return results[0];
  }

  #ready(scope: string, what: string): void {
    this.#assertOpen();
    requireScope(this.#auth, scope, what);
  }
}

function requireScope(auth: AuthContext, scope: string, what: string): void {
  if (!hasScope(auth, scope)) {
    throw new FlamingoError("FORBIDDEN_SCOPE", `This credential may not ${what}: it lacks the '${scope}' scope.`, {
      details: { requiredScope: scope },
    });
  }
}

async function bindingModule(binding: StoredBinding): Promise<CodeModule> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify([binding.definition.source, CODE_CPU_LIMIT_MS])),
  );
  const key = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return { key, source: binding.definition.source, cpuMs: CODE_CPU_LIMIT_MS };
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
function codeFailure(binding: string | null, method: string | null, thrown: CodeThrown): FlamingoError {
  if (thrown.error) return FlamingoError.fromBody(thrown.error);
  const where = binding ? `env.${binding}.${method}()` : "The code";
  return new FlamingoError("CODE_ERROR", `${where} threw ${thrown.name}: ${thrown.message}`, {
    details: {
      ...(binding ? { binding, method } : {}),
      error: thrown.name,
      ...(thrown.stack ? { stack: thrown.stack } : {}),
    },
  });
}

/** `error`, naming the binding it came from (the innermost one) and, for the caller's own code, its console output. */
function withContext(error: FlamingoError, binding: string | null, method: string | null, logs: CodeLogLine[]): FlamingoError {
  const addBinding = binding !== null && !("binding" in error.details);
  const addLogs = logs.length > 0 && !("logs" in error.details);
  if (!addBinding && !addLogs) return error;
  return new FlamingoError(error.code, error.message, {
    details: { ...error.details, ...(addBinding ? { binding, method } : {}), ...(addLogs ? { logs } : {}) },
    hint: error.hint,
    retryable: error.retryable,
    status: error.status,
  });
}

async function withDeadline<T>(promise: Promise<T>, ms: number, binding: string | null, method: string | null): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const where = binding ? `env.${binding}.${method}()` : EXECUTE_LABEL;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new FlamingoError("CODE_TIMEOUT", `${where} did not finish within ${ms} ms.`, {
            details: { ...(binding ? { binding, method } : {}), timeoutMs: ms },
          }),
        ),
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
