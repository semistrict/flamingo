import type { AuthContext, RecordEnvelope, UsageMetric } from "@flamingo/protocol";
import type { Env } from "../../env.ts";
import type { ColumnCodec } from "../data-codec.ts";
import type { DatabaseRolesStore } from "../database-roles.ts";
import type { DatabaseRulesStore } from "../database-rules.ts";
import type { ApiCallPlan, PageApiStore } from "../page-apis.ts";

/** A one-time request for a person to enter a `$secret` value. */
export interface SecretRequestInfo {
  id: string;
  path: string;
  field: string;
  label: string | null;
  expiresAt: number;
  fulfilledAt: number | null;
}

export interface DatabaseApisRuntimeMeta {
  orgId: string;
  databaseId: string;
}

export interface DatabaseApisRuntimeDependencies {
  /** Durable Object SQLite primitive only (never full ctx or DatabaseDO). */
  sql: SqlStorage;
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
  >;
  /** Database-scoped roles sub-store for owner checks on secret requests. */
  rolesStore: Pick<DatabaseRolesStore, "assertOwner">;
  /** Security Rules sub-store for `allow invoke` checks. */
  rulesStore: Pick<DatabaseRulesStore, "rules">;
  /** Column codec for `_secret_requests.label` (reads plain text and legacy sealed BLOBs). */
  secretRequestLabel: ColumnCodec;
  /** Narrow DatabaseDO metadata, auth, quota, metering, and record callbacks. */
  getMetaOrThrow(): DatabaseApisRuntimeMeta;
  assertOrg(auth: AuthContext): DatabaseApisRuntimeMeta;
  hydrateAuth(auth: AuthContext): AuthContext;
  ensureQuota(meta: DatabaseApisRuntimeMeta, neededOps: number): Promise<void>;
  chargeUsageSync(auth: AuthContext, metric: UsageMetric, units: number, deductFromOpLease?: boolean): number;
  getRecordSync(docPath: string): RecordEnvelope | null;
  updateRecord(
    auth: AuthContext,
    rawPath: string,
    patch: Record<string, unknown>,
    opts?: {
      ifVersion?: number;
      _inTransaction?: (current: RecordEnvelope) => void;
    },
  ): Promise<RecordEnvelope>;
}

export interface ApisRuntimeState {
  apiRefreshes: Map<string, Promise<ApiCallPlan | null>>;
}

export function createApisRuntimeState(): ApisRuntimeState {
  return { apiRefreshes: new Map() };
}
