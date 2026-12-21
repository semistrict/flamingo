import { RpcTarget } from "capnweb";
import {
  DatabaseNameSchema,
  EMBED_LIMITS,
  FlamingoError,
  type EmbeddedSiteRpcApi,
  type SiteDatabaseRpcApi,
} from "@flamingo/protocol";
import { sha256Hex } from "@flamingo/core";
import { orgMemberOnly } from "../auth.ts";
import { cloneDatabase } from "../copies.ts";
import { resolveEmbedAuth } from "../embed/grants.ts";
import type { Env } from "../env.ts";
import { rpcGuard } from "../rpc-errors.ts";
import type { CurrentAuth } from "./guards.ts";
import { SiteDatabaseCapability } from "./site.ts";

/** A page shown inside another app, as the viewer its credential stands for on each call. */
export class EmbeddedSiteCapability extends RpcTarget implements EmbeddedSiteRpcApi {
  readonly #env: Env;
  readonly #databaseId: string;
  readonly #origin: string;
  readonly #current: CurrentAuth;

  constructor(env: Env, page: { orgId: string; databaseId: string }, credential: string, origin: string) {
    super();
    this.#env = env;
    this.#databaseId = page.databaseId;
    this.#origin = origin;
    this.#current = async () => ({ ...(await resolveEmbedAuth(env, credential, page, origin)), surface: null });
  }

  database(): Promise<SiteDatabaseRpcApi> {
    return rpcGuard(
      async () =>
        new SiteDatabaseCapability(this.#env, await this.#current(), this.#databaseId, this.#origin, this.#current),
    );
  }

  clone(input: { name: string; key: string }): Promise<{ databaseId: string; partial: boolean }> {
    return rpcGuard(async () => {
      if (typeof input?.key !== "string" || !input.key || input.key.length > EMBED_LIMITS.keyChars) {
        throw new FlamingoError("INVALID_QUERY", `'key' must be a string of 1-${EMBED_LIMITS.keyChars} characters.`);
      }
      const auth = orgMemberOnly(await this.#current());
      // The id is the retry's memory: one key of one viewer names one copy of this database.
      const id = `db_${(await sha256Hex(JSON.stringify([auth.uid, this.#databaseId, input.key]))).slice(0, 26)}`;
      const name = String(input.name ?? "").trim().slice(0, DatabaseNameSchema.maxLength ?? 64).trim();
      const { database, partial } = await cloneDatabase(
        this.#env,
        auth,
        { databaseId: this.#databaseId, id, ...(name ? { name } : {}) },
        "rpc",
      );
      return { databaseId: database.id, partial };
    });
  }
}
