import type { AuthContext, SiteApi, SiteApiStatus, UsageMetric } from "@flamingo/protocol";
import type { Env } from "../../env.ts";
import type { Consumer } from "../connections.ts";
import type { DatabaseRolesStore } from "../database-roles.ts";
import type { DatabaseRulesStore } from "../database-rules.ts";
import type { ApiCallPlan, PageApiStore } from "../page-apis.ts";
import type { SecretStore } from "../secret-store.ts";

/** A one-time request for a person to enter a `$secret` value. */
export interface SecretRequestInfo {
  id: string;
  path: string;
  field: string;
  label: string | null;
  expiresAt: number;
  fulfilledAt: number | null;
}

/** One installed API as somebody who may call it sees it, with what deciding on its connection takes. */
export interface InspectedPageApi {
  id: string;
  api: SiteApi;
  status: Omit<SiteApiStatus, "connectUrl">;
  /** The site's request for an organization connection, if it uses one. */
  consumer: Consumer | null;
  siteHasBindings: boolean;
}

export interface DatabaseApisRuntimeMeta {
  orgId: string;
  databaseId: string;
}

export interface DatabaseApisRuntimeDependencies {
  /** Durable Object SQLite & transaction primitives only (never full ctx or DatabaseDO). */
  sql: SqlStorage;
  transactionSync<T>(fn: () => T): T;
  /** Worker bindings for OrgDO connection inspection and shared OAuth accounts. */
  env: Env;
  /** Installed outside APIs and OAuth connection storage sub-store. */
  pageApis: Pick<
    PageApiStore,
    | "principalFor"
    | "listSync"
    | "getSync"
    | "findByHostSync"
    | "generation"
    | "status"
    | "planCall"
    | "sealConnection"
    | "connectionRowSync"
    | "writeConnectionSync"
    | "oauthStart"
    | "oauthClient"
    | "deleteConnectionSync"
    | "webhook"
  >;
  /** Encrypted secret storage for API credentials. */
  secretStore: Pick<SecretStore, "seal" | "setFieldSync">;
  /** Database-scoped roles sub-store for owner checks on secret requests. */
  rolesStore: Pick<DatabaseRolesStore, "assertOwner">;
  /** Security Rules sub-store for `allow invoke` checks. */
  rulesStore: Pick<DatabaseRulesStore, "rules">;
  /** Whether the site has stored bindings (`bindings/*.ts`), which call outside APIs as automation. */
  hasStoredBindingsSync(): boolean;
  /** Narrow DatabaseDO metadata, auth, quota, and metering callbacks. */
  getMetaOrThrow(): DatabaseApisRuntimeMeta;
  assertOrg(auth: AuthContext): DatabaseApisRuntimeMeta;
  hydrateAuth(auth: AuthContext): AuthContext;
  ensureQuota(meta: DatabaseApisRuntimeMeta, neededOps: number): Promise<void>;
  chargeUsageSync(auth: AuthContext, metric: UsageMetric, units: number, deductFromOpLease?: boolean): number;
}

export interface ApisRuntimeState {
  apiRefreshes: Map<string, Promise<ApiCallPlan | null>>;
}

export function createApisRuntimeState(): ApisRuntimeState {
  return { apiRefreshes: new Map() };
}
