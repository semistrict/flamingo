import {
  BatchOperationSchema,
  BatchRequestSchema,
  CALLER_BINDING_NAME,
  DATABASE_BINDING_NAME,
  ENV_TYPES,
  FlamingoError,
  LiveQuerySchema,
  parseInput,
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
  type LiveQuery,
  type QueryRequest,
  type QueryResponse,
  type RecordEnvelope,
  type WatchEvent,
} from "@flamingo/protocol";
import {
  CODE_CPU_LIMIT_MS,
  type ApiGrantSnapshot,
  type BindingHost,
  type CodeHost,
  type CodeLogs,
  type CodeModule,
  type CodeOutcome,
  type CodeRuntime,
  type CodeThrown,
  type DatabaseHost,
  type EnvHost,
  type InspectedModule,
  type OpenBinding,
  type Watch,
} from "./runtime.ts";

/** How a binding reaches its database: trusted, with no Security Rules (its auth carries `bindingId`). */
export interface CodeDatabase {
  get(path: string): Promise<RecordEnvelope | null>;
  query(request: QueryRequest): Promise<QueryResponse>;
  /** Apply `operations` atomically. */
  batch(operations: BatchOperation[]): Promise<{ results: unknown[]; commitSeq?: number }>;
  /**
   * Follow `query` on the database's live query engine: `onChange` gets a snapshot, then each
   * change, in order and one at a time (each delivered once the previous one's `onChange`
   * settled). Starts over with a fresh snapshot when it cannot catch up. Resolves once watching.
   */
  watch(query: LiveQuery, onChange: (event: WatchEvent) => unknown): Promise<Watch>;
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

/** Who an `env` is for, the bindings it holds (`allow invoke`), and every binding (what bindings themselves may use). */
export interface CodeEnvGrant {
  caller: CodeCaller;
  bindings: string[];
  allBindings: string[];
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
  prepareExecution(auth: AuthContext): Promise<CodeEnvGrant>;
  /**
   * Authorize a page's or client's connection to `env` (scope), as {@link prepareExecution} does a
   * run, without counting one: each binding it starts is counted ({@link prepareBinding}).
   */
  prepareConnection(auth: AuthContext): Promise<CodeEnvGrant>;
  /** Start binding `name` for a run of `auth`'s (quota) and count it: its definition. */
  prepareBinding(auth: AuthContext, name: string): Promise<StoredBinding>;
  /** The database as `auth`: with a `bindingId` (a binding's), no Security Rules apply. */
  database(auth: AuthContext): CodeDatabase;
  /**
   * `env.DB` of `code_execute` code: the capability a page's `env.DB` is, for whoever `current()`
   * says on each call (it throws once the run ended): Security Rules enforced, no writes to the
   * `flamingo:` collections.
   */
  callerDatabase(current: () => AuthContext): unknown;
  /** Call an installed outside API (`flamingo:apis`) for a binding. */
  fetch(auth: AuthContext, request: Request): Promise<Response>;
  /** Grant state and approved sub-account resources on installed API `apiId` for a binding (invoked with the binding's auth; org grant inspection uses the caller). */
  apiGrants?: (auth: AuthContext, apiId: string) => Promise<ApiGrantSnapshot>;
  /** Add a finished run to the database log (console output, failure). */
  record(auth: AuthContext, run: CodeRunRecord): Promise<void>;
}

/** How long one `code_execute` run may take, its bindings' work included. */
export const CODE_TIMEOUT_MS = 60_000;
/** Most outside API calls the bindings of one `code_execute` run may make. */
export const MAX_CODE_FETCHES = 50;

/**
 * `env` held by a page or a client, for as long as its connection lasts, rather than by code:
 * `env.CALLER` and the bindings it may use (`allow invoke`), each started on first use and shared
 * by every call for it. `env.DB`, the database as the caller with Security Rules enforced, is the
 * connection's own database capability, not the runner's.
 */
export interface CodeConnection {
  readonly caller: CodeCaller;
  /** The bindings `allow invoke` admits the caller to. */
  readonly bindings: readonly string[];
  /** `env.<NAME>`: binding `name`'s instance for this connection ({@link OpenBinding.instance}). */
  binding(name: string): Promise<unknown>;
  /** End the connection: stop every binding instance it started, and log each one. */
  close(): Promise<void>;
}

/** What bounds a session, and what using it after it ends says. */
interface SessionLimits {
  /** Outside API calls its bindings may make in all (`null`: only quota bounds them, each call counted). */
  maxFetches: number | null;
  ended: { message: string; hint: string };
}

/** A `code_execute` run: one agent step, so its bindings' outside API calls are bounded too. */
const RUN_LIMITS: SessionLimits = {
  maxFetches: MAX_CODE_FETCHES,
  ended: { message: "This run already finished: its env no longer works.", hint: "Await every env call before the code returns." },
};

/** A page's or client's connection: it may last hours, so only quota bounds it. */
const CONNECTION_LIMITS: SessionLimits = {
  maxFetches: null,
  ended: { message: "This connection's env is closed: its bindings no longer work.", hint: "Get env again (db.env())." },
};
/** A binding's credential: like a service key, it reads and writes whatever its caller's credential allows. */
const BINDING_SCOPES = ["data:read", "data:write"];

/**
 * Runs `code_execute` code and the stored bindings it uses, and holds the bindings of pages' and
 * clients' connections ({@link CodeRunner.connect}). Builds each `env` (the caller, the database
 * as the caller and the bindings it may use), starts each binding's instance on first use (one per run or connection,
 * shared by everything in it, trusted to reach the database with no Security Rules), enforces
 * limits, stops everything once the run or connection ends, and logs. The calls made on bindings,
 * and on the objects they return, go straight to the binding's sandbox. Runtime-agnostic: the
 * sandbox and the database are the {@link CodeEnvironment}'s.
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
    const session = new Session(this.#env, runAuth, caller, allBindings, RUN_LIMITS);
    const db = this.#env.callerDatabase(() => {
      session.assertOpen();
      return runAuth;
    });
    const host = new CodeRunHost(session, bindings, db);
    const started = Date.now();
    let outcome: CodeOutcome | null = null;
    try {
      try {
        outcome = await withDeadline(this.#env.runtime.execute({ key: null, source, cpuMs: CODE_CPU_LIMIT_MS }, host), CODE_TIMEOUT_MS);
      } finally {
        await session.close();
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
   * `env` for `auth`'s connection (a page, or a client over RPC): its bindings live until
   * {@link CodeConnection.close}, with no run deadline (each call keeps its CPU limit).
   */
  async connect(auth: AuthContext): Promise<CodeConnection> {
    const { caller, bindings, allBindings } = await this.#env.prepareConnection(auth);
    const session = new Session(this.#env, { ...auth, bindingId: null }, caller, allBindings, CONNECTION_LIMITS);
    return {
      caller,
      bindings,
      binding: (name) => session.binding(name, bindings),
      close: () => session.close(),
    };
  }

  /**
   * What `code_execute` code's `env` holds for `auth` (`CALLER`, `DB` and the stored bindings), or
   * one entry in full (TypeScript declarations included).
   */
  async describe(auth: AuthContext, name?: string): Promise<EnvEntryInfo[] | EnvEntryDescription> {
    const database: EnvEntryDescription = {
      name: DATABASE_BINDING_NAME,
      kind: "database",
      description:
        "The database as you, as a page's env.DB is: Security Rules decide what you may read and write (get, query, create, update, delete, batch), and the flamingo: collections are read-only. Inside a stored binding, this.env.DB has no Security Rules (bindings are trusted server code that decides what this.env.CALLER may do), and adds watch.",
    };
    const caller: EnvEntryDescription = {
      name: CALLER_BINDING_NAME,
      kind: "caller",
      description: "Who the code runs for (read only): uid, principalType, name, roles, agent and session.",
    };
    const bindings = await this.#env.listBindings(auth);
    if (name === undefined) {
      const entries = await Promise.all(bindings.map((b) => this.#bindingInfo(b)));
      return [caller, database, ...entries];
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

/** One started binding instance of a session. */
interface Started {
  name: string;
  auth: AuthContext;
  started: number;
  binding: OpenBinding;
}

/**
 * One `code_execute` run, or one connection's `env`, and everything it starts: the binding
 * instances (one per binding, started on first use), the fetch budget, and the end, after which
 * nothing of it works.
 */
class Session {
  readonly caller: CodeCaller;
  readonly allBindings: readonly string[];
  readonly #env: CodeEnvironment;
  readonly #auth: AuthContext;
  readonly #limits: SessionLimits;
  readonly #instances = new Map<string, Promise<unknown>>();
  readonly #started: Started[] = [];
  readonly #watches = new Set<Watch>();
  #fetches = 0;
  #open = true;

  constructor(env: CodeEnvironment, auth: AuthContext, caller: CodeCaller, allBindings: readonly string[], limits: SessionLimits) {
    this.#env = env;
    this.#auth = auth;
    this.caller = caller;
    this.allBindings = allBindings;
    this.#limits = limits;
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
      // The session ended while the binding started: nobody will use it.
      await finish(this.#env, { name, auth, started, binding: opened.binding });
      this.assertOpen();
    }
    this.#started.push({ name, auth, started, binding: opened.binding });
    return opened.binding.instance;
  }

  countFetch(): void {
    const max = this.#limits.maxFetches;
    if (max !== null && ++this.#fetches > max) {
      throw new FlamingoError("INVALID_QUERY", `The bindings of one code_execute run may call outside APIs at most ${max} times.`);
    }
  }

  assertOpen(): void {
    if (!this.#open) {
      throw new FlamingoError("INVALID_QUERY", this.#limits.ended.message, { hint: this.#limits.ended.hint });
    }
  }

  /** Grant state and approved sub-account resources on installed API `apiId` for a binding. */
  async apiGrants(auth: AuthContext, apiId: unknown): Promise<ApiGrantSnapshot> {
    this.assertOpen();
    if (typeof apiId !== "string" || apiId.trim().length === 0) {
      throw new FlamingoError("INVALID_QUERY", "env.APIS.open() takes a non-empty API id.");
    }
    if (!this.#env.apiGrants) {
      return { state: "not_connection", resources: [], orgResources: [] };
    }
    return this.#env.apiGrants(auth, apiId.trim());
  }

  /**
   * A watch for the session (`start` opens it, delivering to the function it is given): its
   * changes reach `onChange` only while the session is open, and it closes with the session.
   */
  async watch(start: (deliver: (event: WatchEvent) => unknown) => Promise<Watch>, onChange: (event: WatchEvent) => unknown): Promise<Watch> {
    const watch = await start((event) => (this.#open ? onChange(event) : undefined));
    if (!this.#open) {
      watch.close();
      this.assertOpen();
    }
    const owned: Watch = {
      close: () => {
        if (this.#watches.delete(owned)) watch.close();
      },
    };
    this.#watches.add(owned);
    return owned;
  }

  /** End the session: close its watches, stop every binding instance it started and log each one's console output. */
  async close(): Promise<void> {
    this.#open = false;
    for (const watch of [...this.#watches]) watch.close();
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

/** An {@link EnvHost} of a session: its caller, and the bindings in `env`. */
class EnvRunHost implements EnvHost {
  readonly caller: CodeCaller;
  readonly bindings: readonly string[];
  protected readonly session: Session;

  constructor(session: Session, bindings: readonly string[]) {
    this.session = session;
    this.caller = session.caller;
    this.bindings = bindings;
  }

  binding(name: string): Promise<unknown> {
    return this.session.binding(name, this.bindings);
  }
}

/** The {@link CodeHost} of `code_execute` code: the caller, the database as the caller, and the bindings it may use. */
class CodeRunHost extends EnvRunHost implements CodeHost {
  readonly db: unknown;

  constructor(session: Session, bindings: readonly string[], db: unknown) {
    super(session, bindings);
    this.db = db;
  }
}

/** The {@link BindingHost} of a binding instance: every binding, the database with no rules, and outside APIs. */
class BindingRunHost extends EnvRunHost implements BindingHost {
  readonly db: DatabaseHost;
  readonly #env: CodeEnvironment;
  readonly #auth: AuthContext;

  constructor(session: Session, env: CodeEnvironment, auth: AuthContext) {
    super(session, session.allBindings);
    this.#env = env;
    this.#auth = auth;
    this.db = new DatabaseBinding(env.database(auth), session);
  }

  async fetch(request: Request): Promise<Response> {
    this.session.assertOpen();
    this.session.countFetch();
    return this.#env.fetch(this.#auth, request);
  }

  apiGrants(apiId: string): Promise<ApiGrantSnapshot> {
    return this.session.apiGrants(this.#auth, apiId);
  }
}

/** A binding's `this.env.DB`: validates what code passes; works only while its run (or connection) does. */
class DatabaseBinding implements DatabaseHost {
  readonly #db: CodeDatabase;
  readonly #session: Session;

  constructor(db: CodeDatabase, session: Session) {
    this.#db = db;
    this.#session = session;
  }

  #assertOpen(): void {
    this.#session.assertOpen();
  }

  async get(path: unknown): Promise<RecordEnvelope | null> {
    this.#assertOpen();
    if (typeof path !== "string" || path.length === 0) throw new FlamingoError("INVALID_QUERY", "env.DB.get() takes a document path.");
    return this.#db.get(path);
  }

  async query(request: unknown): Promise<QueryResponse> {
    this.#assertOpen();
    return this.#db.query(parseInput(QueryRequestSchema, request, "env.DB.query()"));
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
    const { operations: ops } = parseInput(BatchRequestSchema, { operations }, "env.DB.batch()");
    const { results } = await this.#db.batch(ops);
    return { results };
  }

  async watch(query: unknown, onChange: (event: WatchEvent) => unknown): Promise<Watch> {
    this.#assertOpen();
    if (typeof onChange !== "function") throw new FlamingoError("INVALID_QUERY", "env.DB.watch() takes a query and a function to call with each change.");
    const live = parseInput(LiveQuerySchema, query, "env.DB.watch()");
    return this.#session.watch((deliver) => this.#db.watch(live, deliver), onChange);
  }

  async #one(raw: Record<string, unknown>, method: string): Promise<unknown> {
    this.#assertOpen();
    const { results } = await this.#db.batch([parseInput(BatchOperationSchema, raw, method)]);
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
