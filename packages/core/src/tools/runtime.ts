import type {
  AuthContext,
  FlamingoErrorBody,
  PrincipalType,
  QueryResponse,
  RecordEnvelope,
  ToolKind,
  ToolLogLine,
} from "@flamingo/protocol";
import { authDisplayName, getEffectiveRoles } from "../rules/flamingo.ts";

/**
 * The seam between Flamingo's tool runner (runtime-agnostic: what a tool may do, its consistency,
 * retries and limits, all in `runner.ts`) and the sandbox that executes a tool's code. Cloudflare
 * implements it with the Dynamic Worker Loader (one isolate per tool version, no network); a Node
 * runtime can implement it with another isolate sandbox. Tool code only ever reaches Flamingo
 * through the {@link ToolHost} it is handed, so the sandbox needs no other capability.
 */
export interface ToolRuntime {
  /**
   * Load `module` and call its default export as `(input, ctx)`: `ctx.auth` is `caller`, and every
   * other `ctx` method calls `host`. Resolves with what the code returned or threw (and its
   * console output); rejects only when the sandbox itself fails (for example a CPU limit).
   */
  run(module: ToolModule, input: unknown, caller: ToolCaller, host: ToolHost): Promise<ToolOutcome>;
  /**
   * Load `module` without calling it: whether it parses, has a default export function, and runs
   * its top-level code without throwing. `null` when it does; what it threw otherwise.
   */
  check(module: ToolModule): Promise<ToolThrown | null>;
}

/** The code a runtime loads: one ES module. */
export interface ToolModule {
  /** Equal keys always mean equal source and limits, so a runtime may reuse a loaded module; `null`: never reuse. */
  key: string | null;
  source: string;
  limits: ToolLimits;
}

export interface ToolLimits {
  /** CPU time one call may use. */
  cpuMs: number;
}

/** CPU time a tool of each kind may use per call. */
export const TOOL_CPU_LIMITS_MS: Readonly<Record<ToolKind, number>> = {
  query: 5_000,
  mutation: 5_000,
  action: 30_000,
};

/** What a tool's code sees as `ctx.auth`: who called it (the tool acts as them). */
export interface ToolCaller {
  uid: string | null;
  principalType: PrincipalType;
  name: string | null;
  /** The caller's effective roles in this database. */
  roles: string[];
  agent: { id: string; name: string | null; kind: "coding" | "runtime" } | null;
  session: { id: string; agentId: string; participants: string[] } | null;
  /** The tool now running (`null` for `tools_run` code). */
  tool: string | null;
}

/** The {@link ToolCaller} of `auth` (hydrated: its roles and session as the database holds them). */
export function toolCallerOf(auth: AuthContext): ToolCaller {
  return {
    uid: auth.uid,
    principalType: auth.principalType,
    name: authDisplayName(auth),
    roles: getEffectiveRoles(auth),
    agent: auth.agent ? { id: auth.agent.id, name: auth.agent.name ?? null, kind: auth.agent.kind } : null,
    session: auth.session
      ? { id: auth.session.id, agentId: auth.session.agentId, participants: [...auth.session.participants] }
      : null,
    tool: auth.toolId ?? null,
  };
}

/**
 * Everything a running tool can reach, as its caller: one object per call, which stops working
 * once the call ends. Arguments come from the tool's code and are untrusted: the host validates
 * them. Its methods reject with `FlamingoError`s; a runtime carries them to the code so that, if
 * the code lets one propagate, {@link ToolThrown.error} brings it back unchanged.
 */
export interface ToolHost {
  get(path: string): Promise<RecordEnvelope | null>;
  query(request: unknown): Promise<QueryResponse>;
  create(collection: string, data: unknown, options?: unknown): Promise<unknown>;
  update(path: string, patch: unknown, options?: unknown): Promise<unknown>;
  delete(path: string, options?: unknown): Promise<unknown>;
  batch(operations: unknown): Promise<unknown>;
  callTool(name: string, input: unknown): Promise<unknown>;
  /** Call an installed outside API (`flamingo:apis`); actions only. */
  fetch(request: Request): Promise<Response>;
}

/** What a tool's code threw. */
export interface ToolThrown {
  name: string;
  message: string;
  stack?: string;
  /** Set when the code let a Flamingo error from its `ctx` propagate: the error, unchanged. */
  error?: FlamingoErrorBody;
}

/** How one run of a tool's code ended, with its console output. */
export type ToolOutcome = ({ ok: true; value: unknown } | { ok: false; thrown: ToolThrown }) & {
  logs: ToolLogLine[];
  /** Console lines beyond the kept ones (`MAX_TOOL_LOG_LINES`). */
  droppedLogs: number;
};

/**
 * `tools_run` code is the body of an async function of `(input, ctx)`: the module a runtime loads
 * for it. The body cannot `import` (nothing is reachable but `ctx` anyway).
 */
export function toolRunModuleSource(code: string): string {
  return `export default async function run(input, ctx) {\n${code}\n}\n`;
}
