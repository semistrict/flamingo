import { RpcTarget } from "capnweb";
import {
  DatabaseNameSchema,
  EMBED_LIMITS,
  FlamingoError,
  type AuthContext,
  type EmbeddedSiteRpcApi,
  type SiteDatabaseRpcApi,
} from "@flamingo/protocol";
import { sha256Hex } from "@flamingo/core";
import { orgMemberOnly } from "../auth.ts";
import { cloneDatabase } from "../copies.ts";
import { resolveEmbedAuth } from "../embed/grants.ts";
import type { Env } from "../env.ts";
import { rpcGuard } from "../rpc-errors.ts";
import { STOP_BINDINGS, type CurrentAuth } from "./guards.ts";
import { SiteDatabaseCapability } from "./site.ts";

/** The page's database, which tells its site once its last holder has let go of it. */
class EmbeddedDatabaseCapability extends SiteDatabaseCapability {
  readonly #onReleased: () => void;

  constructor(
    env: Env,
    auth: AuthContext,
    databaseId: string,
    origin: string,
    current: CurrentAuth,
    onReleased: () => void,
  ) {
    super(env, auth, databaseId, origin, current);
    this.#onReleased = onReleased;
  }

  override [Symbol.dispose](): void {
    super[Symbol.dispose]();
    this.#onReleased();
  }
}

/**
 * A page shown inside another app, as the viewer its credential stands for on each call. A
 * credential lasts minutes and a page may stay open for days: {@link renew} takes the next one, for
 * everything already handed out too.
 */
export class EmbeddedSiteCapability extends RpcTarget implements EmbeddedSiteRpcApi {
  readonly #env: Env;
  readonly #page: { orgId: string; databaseId: string };
  readonly #origin: string;
  readonly #databases = new Set<EmbeddedDatabaseCapability>();
  #credential: string;
  #renewal: Promise<void> = Promise.resolve();
  #uid: string | null = null;
  #released = false;
  #accessEnds = 0;
  #lapse: ReturnType<typeof setTimeout> | undefined;

  constructor(env: Env, page: { orgId: string; databaseId: string }, credential: string, origin: string) {
    super();
    this.#env = env;
    this.#page = page;
    this.#credential = credential;
    this.#origin = origin;
  }

  database(): Promise<SiteDatabaseRpcApi> {
    return rpcGuard(async () => {
      const auth = await this.#current();
      const database: EmbeddedDatabaseCapability = new EmbeddedDatabaseCapability(
        this.#env,
        auth,
        this.#page.databaseId,
        this.#origin,
        () => this.#current(),
        () => {
          this.#databases.delete(database);
          this.#stopWaiting();
        },
      );
      this.#databases.add(database);
      return database;
    });
  }

  renew(credential: string): Promise<void> {
    const renewed = this.#viewer(String(credential)).then(() => {
      this.#credential = String(credential);
    });
    // What is called after this goes by the new one, without having to wait for the answer.
    this.#renewal = renewed.catch(() => undefined);
    return rpcGuard(() => renewed);
  }

  clone(input: { name: string; key: string }): Promise<{ databaseId: string; partial: boolean }> {
    return rpcGuard(async () => {
      if (typeof input?.key !== "string" || !input.key || input.key.length > EMBED_LIMITS.keyChars) {
        throw new FlamingoError("INVALID_QUERY", `'key' must be a string of 1-${EMBED_LIMITS.keyChars} characters.`);
      }
      const { databaseId } = this.#page;
      const auth = orgMemberOnly(await this.#current());
      // The id is the retry's memory: one key of one viewer names one copy of this database.
      const id = `db_${(await sha256Hex(JSON.stringify([auth.uid, databaseId, input.key]))).slice(0, 26)}`;
      const name = String(input.name ?? "").trim().slice(0, DatabaseNameSchema.maxLength ?? 64).trim();
      const { database, partial } = await cloneDatabase(
        this.#env,
        auth,
        { databaseId, id, ...(name ? { name } : {}) },
        "rpc",
      );
      return { databaseId: database.id, partial };
    });
  }

  [Symbol.dispose](): void {
    this.#released = true;
    this.#stopWaiting();
  }

  async #current(): Promise<AuthContext> {
    await this.#renewal;
    return this.#viewer(this.#credential);
  }

  /** Whom `credential` stands for now: the same viewer every time, whichever credential it is. */
  async #viewer(credential: string): Promise<AuthContext> {
    const { expiresAt, ...auth } = await resolveEmbedAuth(this.#env, credential, this.#page);
    if (this.#uid !== null && this.#uid !== auth.uid) {
      throw new FlamingoError("UNAUTHENTICATED", "This access is for another viewer than the page was opened by.");
    }
    this.#uid = auth.uid;
    this.#stopBindingsAt(expiresAt!);
    // Its end was checked just now. What this call starts may go on, by the credentials that follow.
    return { ...auth, surface: null };
  }

  /** A page calls the bindings it holds directly, past any check here: they stop when its access does. */
  #stopBindingsAt(expiresAt: number): void {
    if (expiresAt <= this.#accessEnds) return;
    this.#accessEnds = expiresAt;
    clearTimeout(this.#lapse);
    this.#lapse = setTimeout(() => {
      for (const database of this.#databases) database[STOP_BINDINGS]();
    }, expiresAt - Date.now());
  }

  /** Nothing is left that could need stopping. */
  #stopWaiting(): void {
    if (this.#released && this.#databases.size === 0) clearTimeout(this.#lapse);
  }
}
