import { newMessagePortRpcSession, type RpcStub, type RpcTarget } from "capnweb";
import { FlamingoClient, type EnvConnection, type FlamingoTransport } from "@flamingo/client";
import type { AuthContext, DatabaseRpcApi } from "@flamingo/protocol";
import { RPC_SESSION_OPTIONS } from "../src/rpc-errors.ts";
import { DatabaseCapability, SiteDatabaseCapability } from "../src/rpc-gateway.ts";
import { env } from "./env.ts";

const ORIGIN = "https://flamingo.test";

/**
 * Serve `capability` over Cap'n Web on a `MessageChannel`, with the session options `/rpc` uses,
 * as the Worker serves it to a client (and a page's shell forwards it to the page): a client of
 * it, using `env` as an app would (`client.env()`), and the capability's stub itself.
 */
export function clientOf(capability: DatabaseCapability | SiteDatabaseCapability): { client: FlamingoClient; db: RpcStub<DatabaseRpcApi> } {
  const channel = new MessageChannel();
  newMessagePortRpcSession(channel.port1, capability as unknown as RpcTarget, RPC_SESSION_OPTIONS);
  const db = newMessagePortRpcSession<DatabaseRpcApi>(channel.port2);
  const transport = {
    withDatabase: () => Promise.reject(new Error("data goes through env.DB here")),
    openDatabase: async (): Promise<EnvConnection> => ({ db: db as unknown as EnvConnection["db"], close: () => db[Symbol.dispose]() }),
  } as unknown as FlamingoTransport;
  return { client: new FlamingoClient(transport), db };
}

/** A hosted page's `env` (`db.env()` in the page), as `viewer`. */
export function pageEnv<Bindings extends object>(viewer: AuthContext, databaseId: string) {
  return clientOf(new SiteDatabaseCapability(env, viewer, databaseId, ORIGIN)).client.env<Bindings>();
}

/** A token client's `env`, as `caller`. */
export function clientEnv<Bindings extends object>(caller: AuthContext, databaseId: string) {
  return clientOf(new DatabaseCapability(env, caller, databaseId, ORIGIN)).client.env<Bindings>();
}
