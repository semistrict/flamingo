import { RpcTarget } from "capnweb";
import {
  doNames,
  parseInput,
  QueryRequestSchema,
  type AssetIntentRequest,
  type AssetIntentResponse,
  type AuthContext,
  type BatchOperation,
  type SiteRpcApi,
  type EditRecordAssetInput,
  type EditRecordAssetResult,
  type EnvInfo,
  type IdentityValue,
  type Person,
  type QueryRequestInput,
  type QueryResponse,
  type ReadRecordAssetInput,
  type ReadRecordAssetResult,
  type RecordEnvelope,
} from "@flamingo/protocol";
import type { CodeConnection } from "@flamingo/core";
import type { Env } from "../env.ts";
import { absolutizeAssetUrls } from "../asset-urls.ts";
import { databaseRoles, orgMemberOnly, requireScope } from "../auth.ts";
import { listPeople } from "../org-members.ts";
import { currentSiteAuth } from "../sites/viewer.ts";
import { rpcGuard } from "../rpc-errors.ts";
import { ConnectionEnv } from "../code/connection.ts";
import { databaseCodeRunner } from "../code/service.ts";

/**
 * Who holds a capability now, asked on every call: it throws once they no longer may use it.
 */
export type CurrentAuth = () => AuthContext | Promise<AuthContext>;

export interface DatabaseGuardPolicy {
  assertReadable?(path: string): void;
  assertQuery?(req: QueryRequestInput): void;
  assertWritable(path: string): void;
}

/** @internal Shared only between apps/cloudflare/src/rpc/* submodules; never re-exported. */
export const DB_INTERNAL = Symbol("dbInternal");
/** @internal Stops the bindings a capability's `env` started; asking for `env` again starts new ones. */
export const STOP_BINDINGS = Symbol("stopBindings");

export interface DatabaseCapabilityContext {
  readonly worker: Env;
  readonly auth: AuthContext;
  readonly databaseId: string;
  readonly origin?: string;
  readonly current: CurrentAuth;
  readonly policy?: DatabaseGuardPolicy;
  stub(orgId?: string): ReturnType<Env["DATABASE_DO"]["getByName"]>;
  run<T>(scope: string, fn: (auth: AuthContext) => Promise<T>, check?: () => void): Promise<T>;
}

/** Every retained viewer must still have a current membership and grant. */
export function pageViewer(env: Env, auth: AuthContext, databaseId: string): CurrentAuth {
  return () => currentSiteAuth(env, auth, databaseId);
}

/**
 * Shared Cap'n Web base for database capabilities (`DatabaseCapability`, `SiteDatabaseCapability`,
 * `CommentsDatabaseCapability`). Exposes only the core data-plane RPC methods on its prototype;
 * internal state and helpers live under the internal {@link DB_INTERNAL} symbol.
 */
export abstract class GuardedDatabaseCapability extends RpcTarget {
  readonly [DB_INTERNAL]: DatabaseCapabilityContext;

  constructor(
    worker: Env,
    auth: AuthContext,
    databaseId: string,
    origin?: string,
    current: CurrentAuth = pageViewer(worker, auth, databaseId),
    policy?: DatabaseGuardPolicy,
  ) {
    super();
    this[DB_INTERNAL] = {
      worker,
      auth,
      databaseId,
      origin,
      current,
      policy,
      stub: (orgId = auth.orgId) => worker.DATABASE_DO.getByName(doNames.site(orgId, databaseId)),
      run: <T>(scope: string, fn: (resolved: AuthContext) => Promise<T>, check?: () => void): Promise<T> =>
        rpcGuard(async () => {
          requireScope(auth, scope);
          check?.();
          const resolved = await current();
          requireScope(resolved, scope);
          return fn(resolved);
        }),
    };
  }

  get(path: string): Promise<RecordEnvelope | null> {
    const ctx = this[DB_INTERNAL];
    return ctx.run(
      "data:read",
      async (auth) => absolutizeAssetUrls(await ctx.stub(auth.orgId).getRecord(auth, path), ctx.origin),
      () => ctx.policy?.assertReadable?.(path),
    );
  }

  create(
    collection: string,
    data: Record<string, unknown>,
    opts?: { id?: string; idempotencyKey?: string; clientMutationId?: string },
  ): Promise<RecordEnvelope> {
    const ctx = this[DB_INTERNAL];
    // Only public options cross the RPC boundary (internal ones carry callbacks).
    return ctx.run(
      "data:write",
      async (auth) =>
        absolutizeAssetUrls(
          await ctx.stub(auth.orgId).createRecord(auth, collection, data, {
            id: opts?.id,
            idempotencyKey: opts?.idempotencyKey,
            clientMutationId: opts?.clientMutationId,
          }),
          ctx.origin,
        ),
      () => ctx.policy?.assertWritable(collection),
    );
  }

  update(
    path: string,
    patch: Record<string, unknown>,
    opts?: { ifVersion?: number; idempotencyKey?: string; clientMutationId?: string },
  ): Promise<RecordEnvelope> {
    const ctx = this[DB_INTERNAL];
    return ctx.run(
      "data:write",
      async (auth) =>
        absolutizeAssetUrls(
          await ctx.stub(auth.orgId).updateRecord(auth, path, patch, {
            ifVersion: opts?.ifVersion,
            idempotencyKey: opts?.idempotencyKey,
            clientMutationId: opts?.clientMutationId,
          }),
          ctx.origin,
        ),
      () => ctx.policy?.assertWritable(path),
    );
  }

  delete(
    path: string,
    opts?: { ifVersion?: number; idempotencyKey?: string; clientMutationId?: string },
  ): Promise<{ deleted: true; path: string; commitSeq?: number }> {
    const ctx = this[DB_INTERNAL];
    return ctx.run(
      "data:write",
      (auth) =>
        ctx.stub(auth.orgId).deleteRecord(auth, path, {
          ifVersion: opts?.ifVersion,
          idempotencyKey: opts?.idempotencyKey,
          clientMutationId: opts?.clientMutationId,
        }),
      () => ctx.policy?.assertWritable(path),
    );
  }

  query(req: QueryRequestInput): Promise<QueryResponse> {
    const ctx = this[DB_INTERNAL];
    return ctx.run(
      "data:read",
      async (auth) =>
        absolutizeAssetUrls(
          await ctx.stub(auth.orgId).queryRecords(auth, parseInput(QueryRequestSchema, req, "query()")),
          ctx.origin,
        ),
      () => {
        ctx.policy?.assertQuery?.(req);
        ctx.policy?.assertReadable?.(req.collection);
      },
    );
  }

  batch(
    operations: BatchOperation[],
    opts?: { idempotencyKey?: string; clientMutationId?: string },
  ): Promise<{ results: unknown[]; commitSeq?: number }> {
    const ctx = this[DB_INTERNAL];
    return ctx.run(
      "data:write",
      async (auth) =>
        absolutizeAssetUrls(
          await ctx.stub(auth.orgId).batch(auth, operations, {
            idempotencyKey: opts?.idempotencyKey,
            clientMutationId: opts?.clientMutationId,
          }),
          ctx.origin,
        ),
      () => {
        if (!ctx.policy) return;
        for (const op of operations) ctx.policy.assertWritable(op.op === "create" ? op.collection : op.path);
      },
    );
  }

  verifyIdentity(
    identity: IdentityValue,
    expected?: { path?: string; field?: string },
  ): ReturnType<SiteRpcApi["verifyIdentity"]> {
    const ctx = this[DB_INTERNAL];
    return ctx.run("data:read", async (auth) => {
      const res = await ctx.stub(auth.orgId).verifyIdentity(auth, identity, expected);
      return {
        valid: res.valid,
        ...(res.reason !== undefined ? { reason: res.reason } : {}),
        ...(res.payload !== undefined ? { payload: res.payload } : {}),
      };
    });
  }
}

const RUN_CONNECTIONS = new WeakMap<ConnectedDatabaseCapability, CodeConnection>();

/**
 * Bind a database capability to an active `code_execute` run's session so `env()` and `binding()`
 * reuse that run's binding instances, fetch cap, and lifecycle instead of opening an unbounded
 * connection. Stored outside the capability's prototype so nothing new is exposed over RPC.
 */
export function bindCapabilityCodeConnection<T extends ConnectedDatabaseCapability>(
  capability: T,
  connection: CodeConnection,
): T {
  RUN_CONNECTIONS.set(capability, connection);
  return capability;
}

/**
 * Adds asset operations and live stored-binding connections (`env()`, `binding()`) shared by
 * direct clients (`DatabaseCapability`) and hosted sites (`SiteDatabaseCapability`), but never
 * exposed to the Shell Comments capability (`CommentsDatabaseCapability`).
 */
export abstract class ConnectedDatabaseCapability extends GuardedDatabaseCapability {
  #code?: ConnectionEnv;
  #codeAuthority?: string;

  // A binding instance captures its caller. Drop it when the caller's authority changes.
  async #connection(auth: AuthContext) {
    const ctx = this[DB_INTERNAL];
    const roles = auth.roleSimulation ? auth.siteRoles : await databaseRoles(ctx.worker, auth, ctx.databaseId);
    const authority = JSON.stringify([auth.member, roles, auth.teams, auth.isGuest, auth.session, auth.scopes]);
    if (!this.#code || this.#codeAuthority !== authority) {
      this.#code?.close();
      this.#codeAuthority = authority;
      this.#code = new ConnectionEnv(() =>
        databaseCodeRunner(ctx.worker, ctx.origin, { orgId: auth.orgId, databaseId: ctx.databaseId }).connect(auth),
      );
    }
    return this.#code;
  }

  /** Who is in the organization, to whom `org_inspect` would say it too, and never more than their names. */
  people(): Promise<Person[]> {
    const ctx = this[DB_INTERNAL];
    return ctx.run("org:read", (auth) => listPeople(ctx.worker, ctx.origin, orgMemberOnly(auth)));
  }

  createAssetIntent(req: AssetIntentRequest): Promise<AssetIntentResponse> {
    const ctx = this[DB_INTERNAL];
    return ctx.run("assets:write", async (auth) =>
      absolutizeAssetUrls(await ctx.stub(auth.orgId).createAssetIntent(auth, req), ctx.origin),
    );
  }

  readAssetText(input: ReadRecordAssetInput): Promise<ReadRecordAssetResult> {
    const ctx = this[DB_INTERNAL];
    return ctx.run("data:read", (auth) => ctx.stub(auth.orgId).readRecordAssetText(auth, input));
  }

  editAsset(input: EditRecordAssetInput): Promise<EditRecordAssetResult> {
    const ctx = this[DB_INTERNAL];
    return ctx.run(
      "assets:write",
      (auth) => {
        requireScope(auth, "data:write");
        return ctx.stub(auth.orgId).editRecordAsset(auth, input);
      },
      () => ctx.policy?.assertWritable(input.path),
    );
  }

  /**
   * `env.CALLER` (the viewer) and the bindings `allow invoke` admits the viewer to.
   */
  env(): Promise<EnvInfo> {
    return this[DB_INTERNAL].run("data:read", async (auth) => {
      const runConnection = RUN_CONNECTIONS.get(this);
      if (runConnection) {
        return { caller: runConnection.caller, bindings: [...runConnection.bindings] };
      }
      return (await this.#connection(auth)).info();
    });
  }

  /** `env.<NAME>`: the binding's instance for this connection, as its caller. */
  binding(name: string): Promise<unknown> {
    return this[DB_INTERNAL].run("data:read", async (auth) => {
      const runConnection = RUN_CONNECTIONS.get(this);
      if (runConnection) {
        return ((await runConnection.binding(String(name))) as { dup(): unknown }).dup();
      }
      return (await this.#connection(auth)).binding(name);
    });
  }

  [STOP_BINDINGS](): void {
    this.#code?.close();
    this.#code = undefined;
  }

  /** Released (the connection ended, or its holder let go): stop its bindings. */
  [Symbol.dispose](): void {
    this.#code?.close();
  }
}
