import type {
  AuditActor,
  AuthContext,
  PageThemeMode,
  RecordEnvelope,
  StoredObjectRef,
  UsageMetric,
} from "@flamingo/protocol";
import type { Env } from "../../env.ts";
import type { DatabaseAssetsStore } from "../database-assets.ts";
import type { DatabaseBindingsStore } from "../database-bindings.ts";
import type { DatabaseLogStore } from "../database-logs.ts";
import type { DatabasePageSlugsStore } from "../database-page-slugs.ts";
import type { DatabaseRulesStore } from "../database-rules.ts";
import type { RecordStore } from "../record-store.ts";

export interface ResolvedSitePage {
  pageId: string;
  route: string;
  title?: string;
  /** When matched via a prior page slug alias, the current canonical route (e.g. `"/new-slug"`) to 308 redirect to. */
  redirectTo?: string;
  databaseName: string;
  contentType: string;
  /** Revalidated on every use, or not stored where the page asks (see `contentCacheControl`). */
  cacheControl: string;
  /** Changes whenever the page's content can (a hash of its document's data). */
  etag: string;
  /** Whether the resolved viewer holds database owner privileges (respecting role simulation). */
  viewerIsOwner?: boolean;
  hideChrome?: boolean;
  comments?: boolean;
  presence?: boolean;
  themeMode?: PageThemeMode;
  body?: string;
  /** The page's file, and the key to read it with (for the Worker serving the page only). */
  object?: StoredObjectRef;
}

export interface DatabaseSiteSummary {
  hasSite: boolean;
  siteRoute: string | null;
  siteUpdatedAt: string | null;
  siteRevision: string | null;
}

export interface DatabaseSitesMeta {
  orgId: string;
  databaseId: string;
  name: string;
}

export interface DatabaseSitesDependencies {
  /** Worker bindings for OrgDO site-summary sync and Dynamic Worker Loader (`LOADER`). */
  env: Env;
  /** Document store for reading `flamingo:pages` and `flamingo:bindings`. */
  records: Pick<RecordStore, "whereSync">;
  /** Assets sub-store for MIME lookup, HTML asset reading, and R2 page asset resolution. */
  assetsStore: Pick<DatabaseAssetsStore, "getAssetMimeTypeSync" | "resolveAssetForPage" | "readTextIfEditable">;
  /** Page slug alias sub-store for prior-link redirects and alias listing. */
  pageSlugs: Pick<DatabasePageSlugsStore, "resolveAliasSync" | "listAliasesForPageSync" | "listAllAliasesSync">;
  /** Security Rules sub-store for page `get`/`list` and binding `invoke` authorization. */
  rulesStore: Pick<DatabaseRulesStore, "rules">;
  /** Database log store for recording code and binding execution runs. */
  logs: Pick<DatabaseLogStore, "append">;
  /** Optional pre-constructed bindings store (defaults to one built from these deps). */
  bindingsStore?: DatabaseBindingsStore;
  /** Narrow DatabaseDO metadata, auth, record, quota, and metering callbacks. */
  getMetaValue(key: string): string | null;
  getMetaOrThrow(): DatabaseSitesMeta;
  assertOrg(auth: AuthContext): DatabaseSitesMeta;
  hydrateAuth(auth: AuthContext): AuthContext;
  actorFromAuth(auth: AuthContext): AuditActor;
  hydrateLiveParticipants(record: RecordEnvelope): RecordEnvelope;
  getRecordSync(docPath: string): RecordEnvelope | null;
  ensureQuota(meta: Pick<DatabaseSitesMeta, "orgId" | "databaseId">, neededOps: number): Promise<void>;
  chargeUsageSync(auth: AuthContext, metric: UsageMetric, units: number, deductFromOpLease?: boolean): number;
}
