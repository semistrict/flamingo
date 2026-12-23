import type { RpcStub } from "capnweb";
import type { CodeCaller, SiteRpcApi, EnvInfo } from "@flamingo/protocol";

/** `env.DB` of a hosted site or client: the site's database as the caller, Security Rules enforced. */
export type EnvDatabase = Pick<SiteRpcApi, "get" | "create" | "update" | "delete" | "query" | "batch">;

/** A database capability a transport holds open (one connection) for `env`, until `close()`. */
export interface EnvConnection {
  readonly db: RpcStub<EnvDatabase & Pick<SiteRpcApi, "env" | "binding">>;
  close(): void;
}

/** What every `env` holds, whatever its bindings. */
export interface EnvBase {
  /** Who you are in this database (read only). */
  readonly CALLER: CodeCaller;
  /** The database as you: what Security Rules let you read and write. */
  readonly DB: RpcStub<EnvDatabase>;
  /** End the connection: every binding instance it started stops. */
  close(): void;
  [Symbol.dispose](): void;
}

/**
 * A page's or client's `env` (`await db.env()`): `CALLER`, `DB`, and each stored binding `allow
 * invoke` admits you to, by name (`env.TRACKER`): a live object, one instance for this connection,
 * whose methods, and those of the objects they return, you call directly. Calls on a result you
 * have not awaited are pipelined (`await env.TRACKER.issue("ENG-1").move("done")` is one round
 * trip). Type the bindings with their declarations (`code_describe`):
 * `db.env<{ TRACKER: Tracker }>()`.
 *
 * Calls on `env` reject with an `Error`: `toFlamingoError(err)` gives its code, message and hint
 * (a binding's own refusals are `CODE_ERROR`, their message unchanged).
 */
export type FlamingoEnv<Bindings extends object = {}> = EnvBase & {
  readonly [K in Exclude<keyof Bindings, keyof EnvBase>]: BindingStub<Bindings[K]>;
};

/** A binding as `env` holds it: a stub of its class (`any` stays `any`, for untyped bindings). */
export type BindingStub<T> = 0 extends 1 & T ? any : RpcStub<T>;

/** `env` over `connection`, holding what `info` says it does. */
export function envOf<Bindings extends object>(connection: EnvConnection, info: EnvInfo): FlamingoEnv<Bindings> {
  const close = () => connection.close();
  const env: Record<PropertyKey, unknown> = { CALLER: info.caller, DB: connection.db };
  // One stub per binding, on first use: the connection's instance (pipelined: no round trip yet).
  const stubs = new Map<string, unknown>();
  for (const name of info.bindings) {
    Object.defineProperty(env, name, {
      enumerable: true,
      get() {
        let stub = stubs.get(name);
        if (stub === undefined) stubs.set(name, (stub = connection.db.binding(name)));
        return stub;
      },
    });
  }
  Object.defineProperty(env, "close", { value: close });
  Object.defineProperty(env, Symbol.dispose, { value: close });
  return Object.freeze(env) as unknown as FlamingoEnv<Bindings>;
}
