import type { AuthContext, CodeCaller, CodeLogLine, FlamingoErrorBody, QueryResponse, RecordEnvelope } from "@flamingo/protocol";
import { authDisplayName, getEffectiveRoles } from "../rules/flamingo.ts";

/**
 * The seam between Flamingo's code runner (runtime-agnostic: what `env` holds, who code acts as,
 * limits, logs, all in `runner.ts`) and the sandbox that executes modules. Cloudflare implements
 * it with the Dynamic Worker Loader (isolates with no network and no bindings of their own); a
 * Node runtime can implement it with another isolate sandbox. Code reaches Flamingo only through
 * the {@link CodeHost} it is handed, so the sandbox needs no other capability.
 */
export interface CodeRuntime {
  /**
   * Run `module` (`export default async function (env) { ... }`) once, with `env` backed by
   * `host`: the caller and the stored bindings, nothing else (no database, no network).
   */
  execute(module: CodeModule, host: CodeHost): Promise<CodeOutcome>;
  /**
   * Call `method` of the class a binding's module exports (an instance whose `this.env` is backed
   * by `host`, which adds the database and outside APIs). A runtime may reuse a loaded module by its key.
   */
  invoke(module: CodeModule, method: string, args: unknown[], host: BindingHost): Promise<CodeOutcome>;
  /** Load a binding's module without calling it: the methods of the class it exports, or what loading threw. */
  inspect(module: CodeModule): Promise<{ methods: string[] } | { thrown: CodeThrown }>;
}

/** One ES module to load. */
export interface CodeModule {
  /** Equal keys always mean equal source and limits, so a runtime may reuse a loaded module; `null`: never reuse. */
  key: string | null;
  source: string;
  /** CPU time one run may use. */
  cpuMs: number;
}

/** CPU time one run (`code_execute` code, or one binding call) may use. */
export const CODE_CPU_LIMIT_MS = 30_000;

/**
 * What one run of `code_execute` code reaches, acting as its caller: the caller and the stored
 * bindings, the database's only door (agent code never touches data itself). One object per run,
 * which stops working once the run ends. Arguments come from the code and are untrusted: the host
 * validates them. Its methods reject with `FlamingoError`s; a runtime carries them to the code so
 * that, if the code lets one propagate, {@link CodeThrown.error} brings it back unchanged.
 */
export interface CodeHost {
  /** `env.CALLER`. */
  readonly caller: CodeCaller;
  /** The stored bindings in `env` (those the caller may use). */
  readonly bindings: readonly string[];
  /** `env.<name>.<method>(...args)`. */
  callBinding(name: string, method: string, args: unknown[]): Promise<unknown>;
}

/** What one call of a stored binding reaches, besides a {@link CodeHost}'s: the database and outside APIs. */
export interface BindingHost extends CodeHost {
  /** `this.env.DB`. */
  readonly db: DatabaseHost;
  /** `fetch()`: outside APIs installed in `flamingo:apis` only. */
  fetch(request: Request): Promise<Response>;
}

/** `env.DB`. */
export interface DatabaseHost {
  get(path: unknown): Promise<RecordEnvelope | null>;
  query(request: unknown): Promise<QueryResponse>;
  create(collection: unknown, data: unknown, options?: unknown): Promise<unknown>;
  update(path: unknown, patch: unknown, options?: unknown): Promise<unknown>;
  delete(path: unknown, options?: unknown): Promise<unknown>;
  batch(operations: unknown): Promise<unknown>;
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
export type CodeOutcome = ({ ok: true; value: unknown } | { ok: false; thrown: CodeThrown }) & {
  logs: CodeLogLine[];
  /** Console lines beyond the kept ones. */
  droppedLogs: number;
};

/** `env.CALLER` of `auth` (hydrated: its roles and session as the database holds them). */
export function codeCallerOf(auth: AuthContext): CodeCaller {
  return {
    uid: auth.uid,
    principalType: auth.principalType,
    name: authDisplayName(auth),
    roles: getEffectiveRoles(auth),
    agent: auth.agent ? { id: auth.agent.id, name: auth.agent.name ?? null, kind: auth.agent.kind } : null,
    session: auth.session
      ? { id: auth.session.id, agentId: auth.session.agentId, participants: [...auth.session.participants] }
      : null,
    binding: auth.bindingId ?? null,
  };
}
