import type { AuthContext, CodeCaller, CodeLogLine, FlamingoErrorBody, GrantedResource, QueryResponse, RecordEnvelope, WatchEvent } from "@flamingo/protocol";
import { authDisplayName, getEffectiveRoles, teamClaims } from "../rules/flamingo.ts";

/**
 * The seam between Flamingo's code runner (runtime-agnostic: what `env` holds, who code runs for,
 * limits, logs, all in `runner.ts`) and the sandbox that executes modules. Cloudflare implements
 * it with the Dynamic Worker Loader (isolates with no network and no bindings of their own); a
 * Node runtime can implement it with another isolate sandbox. Code reaches Flamingo only through
 * the {@link CodeHost} it is handed, so the sandbox needs no other capability.
 *
 * Stored bindings are live objects, not procedures: {@link CodeRuntime.open} starts one instance
 * of a binding's class for a run, and code calls its methods directly, along with the methods of
 * whatever objects those return (a runtime passes them by reference, as capabilities, with
 * promise pipelining where it can). The runner never sees those calls; it decides who gets which
 * instance, and stops them all when the run ends.
 *
 * Modules are TypeScript (JavaScript is TypeScript too): a runtime compiles them, erasing types
 * without checking them, and extracts a binding's declarations from its own source.
 */
export interface CodeRuntime {
  /**
   * Run `module` (`export default async function (env) { ... }`) once, with `env` backed by
   * `host`: the caller, the database as the caller (Security Rules enforced) and the stored
   * bindings, nothing else (no network).
   */
  execute(module: CodeModule, host: CodeHost): Promise<CodeOutcome>;
  /**
   * Start one instance of the class a binding's module exports, for one run: `this.env` backed by
   * `host`, which adds the database and outside APIs. Each instance is a sandbox of its own.
   */
  open(module: CodeModule, host: BindingHost): Promise<OpenOutcome>;
  /**
   * Load a binding's module without starting it: the methods of the class it exports and its
   * declarations, or what compiling or loading it threw.
   */
  inspect(module: CodeModule): Promise<InspectedModule | { thrown: CodeThrown }>;
}

/** One ES module to load. */
export interface CodeModule {
  /** Equal keys always mean equal source and limits, so a runtime may reuse a loaded module; `null`: never reuse. */
  key: string | null;
  /** TypeScript (or JavaScript). */
  source: string;
  /** CPU time one run may use. */
  cpuMs: number;
}

/** A binding's module, loaded without starting it. */
export interface InspectedModule {
  /** The public methods of the class it exports. */
  methods: string[];
  /** Its TypeScript declarations (`.d.ts`), extracted from its source: what `code_describe` shows. */
  types: string;
  /**
   * Where the declarations could not say exactly what the source does (`line:column: message`),
   * such as a method without a return type annotation, which shows as inferred or `unknown`.
   */
  typeWarnings: string[];
}

/** CPU time a sandbox may use per call into it (a `code_execute` run, or one call of a binding's). */
export const CODE_CPU_LIMIT_MS = 30_000;

/**
 * What every `env` holds: the caller and stored bindings. One object per run (or binding
 * instance), which stops working once the run ends. Arguments come from the code and are
 * untrusted. Its methods reject with `FlamingoError`s; a runtime carries them to the code so that,
 * if the code lets one propagate, {@link CodeThrown.error} brings it back unchanged.
 */
export interface EnvHost {
  /** `env.CALLER`. */
  readonly caller: CodeCaller;
  /** The stored bindings in `env`. */
  readonly bindings: readonly string[];
  /**
   * `env.<NAME>`: binding `name`'s instance for this run ({@link OpenBinding.instance}), started on
   * first use and shared by the code and every binding in the run.
   */
  binding(name: string): Promise<unknown>;
}

/**
 * What one run of `code_execute` code reaches, for its caller: what a page reaches for its viewer.
 * The stored bindings `allow invoke` admits the caller to, and the database as the caller.
 */
export interface CodeHost extends EnvHost {
  /**
   * `env.DB`: the database as the caller, Security Rules enforced, with no writes to the
   * `flamingo:` collections. It is the very capability a page's `env.DB` is (the runtime's own,
   * opaque to the runner, like a binding's instance), and stops working when the run ends.
   */
  readonly db: unknown;
}

/** Resolution state of an installed API's organization connection grant for the current caller. */
export type ApiGrantState = "ready" | "needs_grant" | "suspended" | "not_connection" | "cannot_resolve";

/** Grant state and approved sub-account resources on an installed API. */
export interface ApiGrantSnapshot {
  state: ApiGrantState;
  resources: GrantedResource[];
  orgResources: GrantedResource[];
}

/**
 * What a running binding reaches: every stored binding (not only those its caller may use), the
 * database with no Security Rules (a binding is trusted server code, like a service key), and
 * outside APIs.
 */
export interface BindingHost extends EnvHost {
  /** `this.env.DB`. */
  readonly db: DatabaseHost;
  /** `fetch()`: outside APIs installed in `flamingo:apis` only. */
  fetch(request: Request): Promise<Response>;
  /** Grant state and approved sub-account resources for an installed API (`this.env.APIS.open(apiId)`). */
  apiGrants?(apiId: string): Promise<ApiGrantSnapshot>;
}

/** A binding's instance, started for one run. */
export interface OpenBinding {
  /** The instance as code holds it (`env.NAME`): the runtime's own capability, opaque to the runner. */
  readonly instance: unknown;
  /** Stop the instance (its methods, and its objects', stop working) and return its console output. */
  close(): Promise<CodeLogs>;
}

/** How starting a binding went: its instance, or what its module or constructor threw. */
export type OpenOutcome = { ok: true; binding: OpenBinding } | ({ ok: false; thrown: CodeThrown } & CodeLogs);

/** Console output of a run. */
export interface CodeLogs {
  logs: CodeLogLine[];
  /** Console lines beyond the kept ones. */
  droppedLogs: number;
}

/** `env.DB`. */
export interface DatabaseHost {
  get(path: unknown): Promise<RecordEnvelope | null>;
  query(request: unknown): Promise<QueryResponse>;
  create(collection: unknown, data: unknown, options?: unknown): Promise<unknown>;
  update(path: unknown, patch: unknown, options?: unknown): Promise<unknown>;
  delete(path: unknown, options?: unknown): Promise<unknown>;
  batch(operations: unknown): Promise<unknown>;
  /**
   * Follow live query `query`: `onChange` gets its records, then every change to them, in order,
   * until the watch is closed or the run (or connection) ends. Resolves once it is watching.
   */
  watch(query: unknown, onChange: (event: WatchEvent) => unknown): Promise<Watch>;
}

/** A live query being followed. */
export interface Watch {
  /** Stop following it. */
  close(): void;
}

/** What code threw. */
export interface CodeThrown {
  name: string;
  message: string;
  stack?: string;
  /** Set when the code let a Flamingo error from its `env` propagate: the error, unchanged. */
  error?: FlamingoErrorBody;
}

/** How one run ended, with its console output. */
export type CodeOutcome = ({ ok: true; value: unknown } | { ok: false; thrown: CodeThrown }) & CodeLogs;

/** `env.CALLER` of `auth` (hydrated: its roles and session as the database holds them). */
export function codeCallerOf(auth: AuthContext): CodeCaller & ReturnType<typeof teamClaims> {
  return {
    uid: auth.uid,
    principalType: auth.principalType,
    name: authDisplayName(auth),
    roles: getEffectiveRoles(auth),
    ...teamClaims(auth),
    agent: auth.agent ? { id: auth.agent.id, name: auth.agent.name ?? null, kind: auth.agent.kind } : null,
    session: auth.session
      ? { id: auth.session.id, agentId: auth.session.agentId, participants: [...auth.session.participants] }
      : null,
  };
}
