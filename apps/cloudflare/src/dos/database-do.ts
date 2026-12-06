import { DurableObject } from "cloudflare:workers";
import {
  AuditLogQuerySchema,
  createId,
  databaseCopyAuditDetails,
  DEFAULT_QUERY_LIMIT,
  doNames,
  extensionIdFromPath,
  FlamingoError,
  isExtensionPath,
  MAX_BATCH_OPS,
  MAX_DOCUMENT_BYTES,
  MAX_QUERY_LIMIT,
  parseCollectionPath,
  parseDocumentPath,
  isGenericAgentDisplayName,
  isReservedPath,
  RESERVED_APIS_COLLECTION,
  RESERVED_PAGES_COLLECTION,
  slugifyMentionHandle,
  toFlamingoError,
  type ActorAgentContext,
  type AgentSessionRecord,
  type AssetIntentRequest,
  type AssetIntentResponse,
  type AuditAction,
  type AuditActor,
  type AuditLogEntry,
  type AuditLogQueryInput,
  type AuditLogQueryResponse,
  type AuditResourceType,
  type AuthContext,
  type BatchOperation,
  type CheckpointRecord,
  type CreateSessionInput,
  type ActiveRulesBundle,
  type DatabaseAgentInfo,
  type DatabaseRulesBundle,
  type DatabaseSummary,
  type DbRefMarker,
  type EditRecordAssetInput,
  type EditRecordAssetResult,
  EditRecordAssetInputSchema,
  type ExpandedAsset,
  type IdentityValue,
  type InstalledExtensionRecord,
  type LiveQueryClientFrame,
  type LiveQueryEventType,
  type LiveQueryServerFrame,
  type MemberContext,
  type OperationCounts,
  type OrderByClause,
  type PageApiStatus,
  type PageLogInput,
  type LogsQueryInput,
  type LogsQueryResponse,
  type LogsWatchInput,
  type LogsWatchResponse,
  PageLogBatchSchema,
  MAX_LOG_MESSAGE_LENGTH,
  type PresenceViewer,
  type PageThemeMode,
  type QueryRequest,
  type QueryWhere,
  type QueryResponse,
  type ReadRecordAssetInput,
  type ReadRecordAssetResult,
  ReadRecordAssetInputSchema,
  type RecordEnvelope,
  type RecordsWatchEvent,
  type RecordsWatchRequest,
  type RecordsWatchResponse,
  type RecordsWatchStopReason,
  type RulesPlanResult,
  type DatabaseCopyAsset,
  type DatabaseCopyKind,
  type DatabaseCopyManifest,
  type DatabaseCopyOrigin,
  type DatabaseCopyPage,
  type DatabaseCopyResult,
  type RulesTestInput,
  RulesTestInputSchema,
  type RulesTestResult,
  type SecurityAuditReport,
  type UsageEvent,
  type UsageMetric,
} from "@flamingo/protocol";
import {
  applyAssetTextEdits,
  applyAtomicPatch,
  AssetPresigner,
  collectSecretRefs,
  getAtFieldPath,
  planSecretWrites,
  setAtFieldPath,
  mapDbRefs,
  buildAssetFieldUpdatePatch,
  buildAssetObjectKey,
  buildSafeFts5Query,
  classifyMembershipChange,
  compileExtensionRules,
  computeQueryHash,
  computeVectorScore,
  DatabaseRules,
  type CompiledRules,
  decodeFloat32Vector,
  defaultRulesBundle,
  encodeFloat32Vector,
  expandAssetsInData,
  extractAssetIds,
  extractFullTextValue,
  extractIndexEntries,
  INDEX_FORMAT_VERSION,
  isSystemQueryField,
  MAX_INDEXED_STRING_LENGTH,
  extractRefs,
  extractVectorValue,
  formatHtmlLintSummary,
  generateAes256SealKey,
  generateEd25519Keypair,
  getAssetIdAtField,
  isAuthenticatedOrgMember,
  isDatabaseDeveloper,
  isEditableTextMime,
  isHtmlPage,
  lintPageHtml,
  matchesSubtreePrefix,
  matchesWhere,
  MAX_EDITABLE_ASSET_BYTES,
  mintSealedIdentity,
  nullifyRefsToTarget,
  prepareRulesBundle,
  type PreparedRulesBundle,
  processDbRefsForWrite,
  processIdentityFieldsForWrite,
  readAssetTextSlice,
  refreshIdentityParticipants,
  resolveInlineServerTimestamps,
  runSecurityAudit,
  type SealedIdentityPayload,
  selectRecordFields,
  sha256Hex,
  sortRecords,
  fullTextFieldsFor,
  unindexedFieldsFor,
  vectorFieldsFor,
  verifySealedIdentity,
} from "@flamingo/core";
import type { Env } from "../env.ts";
import { assertDatabaseGrant, resolveAuthContext } from "../auth.ts";
import { mintAssetDownloadUrl, mintAssetUploadUrl } from "../asset-urls.ts";
import { jsonError } from "../http.ts";
import { listOrgExtensions } from "../extensions.ts";
import { preserveFlamingoErrors } from "./rpc-errors.ts";
import { refreshTokens } from "../oauth-tokens.ts";
import { SECRET_TABLES_SQL, SecretStore, type SealedFieldSecret } from "./secret-store.ts";
import { addMissingColumns } from "./sql-schema.ts";
import { assertTemplateCopyable, readCopyPage } from "./database-copy.ts";
import { DatabaseLogStore, LOG_TABLES_SQL } from "./database-logs.ts";
import {
  apiBinding,
  INSTALLER_PRINCIPAL,
  PAGE_API_COLUMN_MIGRATIONS,
  PAGE_API_TABLES_SQL,
  PageApiStore,
  parsePageApi,
  notConnected,
  type ApiCallPlan,
  type ApiCallStep,
  type ApiOAuthClient,
  type ApiOAuthStart,
  type ApiTokens,
  type InstalledApi,
} from "./page-apis.ts";

/** A one-time request for a person to enter a `$secret` value. */
export interface SecretRequestInfo {
  id: string;
  path: string;
  field: string;
  label: string | null;
  expiresAt: number;
  fulfilledAt: number | null;
}

const SECRET_REQUEST_TTL_MS = 60 * 60 * 1000;

/** Staging files costs storage: only signed-in org members whose credential carries `assets:write`. */
function assertCanStageAssets(auth: AuthContext): void {
  if (!isAuthenticatedOrgMember(auth)) {
    throw new FlamingoError("UNAUTHENTICATED", "Sign in as a member of this organization to upload files.");
  }
  if (!auth.scopes.includes("*") && !auth.scopes.includes("assets:write")) {
    throw new FlamingoError("FORBIDDEN_SCOPE", "This token lacks the 'assets:write' scope.", {
      details: { requiredScope: "assets:write" },
    });
  }
}

function bearerPlan(apiId: string, accessToken: string): ApiCallPlan {
  return { apiId, headers: { Authorization: `Bearer ${accessToken}` }, query: {} };
}

interface PreparedDocumentWrite {
  data: Record<string, unknown>;
  sealedSecrets: SealedFieldSecret[];
  secretFieldPaths: string[];
  /** An `flamingo:apis` update that changes where its credentials go (drop its connections). */
  rebindsApi: boolean;
}

interface DbMeta {
  orgId: string;
  databaseId: string;
  name: string;
  ownerId: string | null;
  seq: number;
  quotaOpsRemaining: number;
  quotaStorageRemaining: number;
  quotaHardLimit: boolean;
  quotaResetsAt: string;
  rulesVersion: number;
}

interface WsPresence {
  id: string;
  uid: string | null;
  name: string;
  initials: string;
  page: string;
  joinedAt: number;
}

/** Hibernation-safe socket state (attachments are capped at 2 KiB; the caller lives in `_live_sockets`). */
/** The `import_token` value of a database whose copy was cancelled (closed for good). */
function cancelledImport(token: string): string {
  return `cancelled:${token}`;
}

/** Columns added after a table's first version: `[table, column, type]`. */
const COLUMN_MIGRATIONS: ReadonlyArray<readonly [string, string, string]> = [
  ["_live_subscriptions", "after_seq", "INTEGER NOT NULL DEFAULT 0"],
];

/** A query's authorized page, before asset expansion. */
interface QueryPage {
  pageSlice: RecordEnvelope[];
  nextCursor: string | null;
  rulesChecked: number;
  rowsScanned: number;
  indexUsed: string;
}

interface WsAttachment {
  socketId: string;
  orgId: string;
  connectedAt: number;
  origin?: string;
  presence?: WsPresence;
  authExpiredNotified?: boolean;
  grantRevokedNotified?: boolean;
}

/** A subscription whose initial snapshot is still being sent: its live events wait here. */
interface PendingSnapshot {
  seq: number;
  frames: LiveQueryServerFrame[];
}

export interface ResolvedSitePage {
  pageId: string;
  route: string;
  databaseName: string;
  contentType: string;
  cacheControl: string;
  etag: string;
  hideChrome?: boolean;
  themeMode?: PageThemeMode;
  body?: string;
  r2ObjectKey?: string;
}

export interface DatabaseSiteSummary {
  hasSite: boolean;
  siteRoute: string | null;
  siteUpdatedAt: string | null;
  siteRevision: string | null;
}

export interface DatabaseInspectorOverview {
  database: {
    id: string;
    orgId: string;
    name: string;
    seq: number;
    rulesVersion: number;
    quotaOpsRemaining: number;
    hasSite: boolean;
    siteRoute: string | null;
  };
  isDeveloper: boolean;
  agents: DatabaseAgentInfo[];
  totalRecords: number;
  collections: Array<{
    path: string;
    count: number;
    lastUpdatedAt: string;
  }>;
  activePresence: PresenceViewer[];
  rules?: ActiveRulesBundle;
  roles?: Array<{
    principalId: string;
    roles: string[];
    updatedAt: string;
  }>;
  checkpoints?: Array<{
    checkpointId: string;
    bookmark: string;
    label: string | null;
    createdAt: string;
  }>;
  assets?: Array<{
    id: string;
    filename: string;
    mimeType: string;
    sizeBytes: number;
    status: string;
    refCount: number;
    createdAt: number;
  }>;
  sessions?: Array<{
    id: string;
    agentId: string;
    status: string;
    participants: string[];
    createdAt: string;
  }>;
  indexes?: Array<{
    collectionPath: string;
    field: string;
    entries: number;
  }>;
}

const DEFAULT_LEASE_OPS = 5_000;
const ASSET_STAGING_TTL_MS = 15 * 60 * 1000;
const ASSET_ORPHAN_GRACE_MS = 60 * 60 * 1000;
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
const CHANGE_LOG_KEEP = 500;
const USAGE_FLUSH_INTERVAL_MS = 60_000;
const DEFAULT_SUB_MAX_EVENTS_PER_SEC = 250;
const SUB_RATE_WINDOW_MS = 1_000;

interface LiveQueryChange {
  collectionPath: string;
  collectionName: string;
  seq: number;
  before: RecordEnvelope | null;
  after: RecordEnvelope | null;
  clientMutationId?: string;
}

interface SubRateState {
  windowStartMs: number;
  sentInWindow: number;
  skippedInWindow: number;
  reportedSkipped: number;
  lastSkippedSeq: number;
}

/** An in-flight long-poll `watchRecords` call waiting on matching live mutations. */
/** The log's own methods: their failures are the caller's to see, not the database's. */
const UNLOGGED_METHODS = new Set(["queryLogs", "watchLogs", "recordPageLogs", "recordApiFailure"]);
/** Methods serving outside API calls (`flamingo:apis`): their failures are logged as `api`. */
const API_METHODS = new Set(["planApiCall", "apiOAuthStart", "apiOAuthClient", "storeApiConnection", "disconnectApi"]);

function isAuthContext(value: unknown): value is AuthContext {
  if (!value || typeof value !== "object") return false;
  const v = value as Partial<AuthContext>;
  return typeof v.orgId === "string" && typeof v.principalType === "string" && Array.isArray(v.scopes);
}


interface LongPollWaiter {
  auth: AuthContext;
  collection: string;
  collectionGroup: boolean;
  recursive: boolean;
  where?: QueryWhere;
  orderBy?: OrderByClause[];
  limit: number;
  afterSeq: number;
  lastSeq: number;
  eventsFilter: Set<LiveQueryEventType> | null;
  returnOnFirst: boolean;
  remainingMaxEvents: number;
  events: RecordsWatchEvent[];
  resolved: boolean;
  resolve: (reason: RecordsWatchStopReason) => void;
}

/**
 * 1 Database = 1 SQLite-backed Cloudflare Durable Object (`db:<orgId>:<databaseId>`).
 * Hosts schemaless nested documents, auto-indexing, Security Rules, opt-in FTS5 full-text &
 * Float32 vector indexing, database-scoped roles, first-class AgentSessions (0..N humans),
 * R2 Assets, `flamingo:pages` static site hosting, hibernating LiveQuery WebSockets,
 * PITR bookmarks, and synchronous operation accounting with OrgDO quota leasing.
 */
export class DatabaseDO extends DurableObject<Env> {
  private cachedRules: { version: number; bundle: PreparedRulesBundle } | null = null;
  private cachedExtensionRules = new Map<string, { sha256: string; compiled: CompiledRules }>();
  private orgExtensionsCache: { loadedAt: number; records: InstalledExtensionRecord[] } | null = null;
  private ftsAvailable = true;
  private readonly secretStore: SecretStore;
  private readonly apiRefreshes = new Map<string, Promise<ApiCallPlan | null>>();
  private readonly pageApis: PageApiStore;
  private readonly subRateState = new Map<string, SubRateState>();
  private readonly socketAuthCache = new Map<string, AuthContext>();
  private readonly pendingSnapshots = new Map<string, PendingSnapshot>();
  private readonly longPollWaiters = new Set<LongPollWaiter>();
  private dispatchChain: Promise<void> = Promise.resolve();
  /** Callers running a copy into this database, with the copy's token. */
  private readonly importers = new WeakMap<AuthContext, string>();
  private readonly logs: DatabaseLogStore;
  private pendingRollbackRestart = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.secretStore = new SecretStore(ctx.storage.sql, env.SECRETS_KEY, () => this.getMetaOrThrow());
    this.logs = new DatabaseLogStore(ctx.storage.sql);
    this.pageApis = new PageApiStore(ctx.storage.sql, this.secretStore, (row) =>
      this.rowToRecord(row as unknown as Parameters<DatabaseDO["rowToRecord"]>[0]),
    );
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(SECRET_TABLES_SQL);
      this.ctx.storage.sql.exec(PAGE_API_TABLES_SQL);
      this.ctx.storage.sql.exec(LOG_TABLES_SQL);
      addMissingColumns(this.ctx.storage.sql, PAGE_API_COLUMN_MIGRATIONS);
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS _meta (
          k TEXT PRIMARY KEY,
          v TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS _db_roles (
          principal_id TEXT PRIMARY KEY,
          roles_json TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS _db_agents (
          agent_id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          handle TEXT NOT NULL,
          kind TEXT NOT NULL,
          last_seen_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS _db_extensions (
          extension_id TEXT PRIMARY KEY,
          record_json TEXT NOT NULL,
          installed_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS _rules (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          bundle_json TEXT NOT NULL,
          version INTEGER NOT NULL DEFAULT 1,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS _records (
          collection_path TEXT NOT NULL,
          collection_name TEXT NOT NULL,
          id TEXT NOT NULL,
          path TEXT NOT NULL UNIQUE,
          version INTEGER NOT NULL DEFAULT 1,
          data_json TEXT NOT NULL,
          owner_id TEXT,
          session_id TEXT,
          created_by_json TEXT,
          updated_by_json TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (collection_path, id)
        );
        CREATE INDEX IF NOT EXISTS idx_records_col_name ON _records (collection_name, id);

        CREATE TABLE IF NOT EXISTS _index_entries (
          collection_path TEXT NOT NULL,
          collection_name TEXT NOT NULL,
          field TEXT NOT NULL,
          val_type INTEGER NOT NULL,
          val_num REAL,
          val_text TEXT,
          record_id TEXT NOT NULL,
          record_path TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_entries_col_field
          ON _index_entries (collection_path, field, val_type, val_num, val_text);
        CREATE INDEX IF NOT EXISTS idx_entries_cg_field
          ON _index_entries (collection_name, field, val_type, val_num, val_text);
        CREATE INDEX IF NOT EXISTS idx_entries_rec ON _index_entries (record_path);

        CREATE TABLE IF NOT EXISTS _refs (
          from_path TEXT NOT NULL,
          field_path TEXT NOT NULL,
          to_path TEXT NOT NULL,
          on_delete TEXT NOT NULL,
          PRIMARY KEY (from_path, field_path, to_path)
        );
        CREATE INDEX IF NOT EXISTS idx_refs_target ON _refs (to_path);

        CREATE TABLE IF NOT EXISTS _assets (
          id TEXT PRIMARY KEY,
          object_key TEXT NOT NULL UNIQUE,
          status TEXT NOT NULL,
          filename TEXT NOT NULL,
          mime_type TEXT NOT NULL,
          size_bytes INTEGER NOT NULL,
          sha256 TEXT,
          ref_count INTEGER NOT NULL DEFAULT 0,
          expires_at INTEGER,
          orphan_since INTEGER,
          created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_assets_sha ON _assets (sha256, status);
        CREATE INDEX IF NOT EXISTS idx_assets_gc ON _assets (status, expires_at, orphan_since);

        CREATE TABLE IF NOT EXISTS _idempotency (
          key TEXT PRIMARY KEY,
          request_hash TEXT NOT NULL,
          response_json TEXT NOT NULL,
          expires_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS _sessions (
          id TEXT PRIMARY KEY,
          agent_id TEXT NOT NULL,
          participants_json TEXT NOT NULL,
          status TEXT NOT NULL,
          metadata_json TEXT NOT NULL,
          public_key_jwk TEXT NOT NULL,
          private_key_jwk TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS _live_subscriptions (
          socket_id TEXT NOT NULL,
          sub_id TEXT NOT NULL,
          collection_path TEXT NOT NULL,
          collection_group INTEGER NOT NULL DEFAULT 0,
          recursive INTEGER NOT NULL DEFAULT 0,
          max_events_per_sec INTEGER NOT NULL DEFAULT 250,
          query_hash TEXT NOT NULL,
          filter_json TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          after_seq INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (socket_id, sub_id)
        );
        CREATE INDEX IF NOT EXISTS idx_live_subs_col ON _live_subscriptions (collection_path);

        CREATE TABLE IF NOT EXISTS _live_sub_deps (
          socket_id TEXT NOT NULL,
          sub_id TEXT NOT NULL,
          dep_path TEXT NOT NULL,
          PRIMARY KEY (socket_id, sub_id, dep_path)
        );
        CREATE INDEX IF NOT EXISTS idx_live_sub_deps_dep ON _live_sub_deps (dep_path);

        CREATE TABLE IF NOT EXISTS _live_sub_members (
          socket_id TEXT NOT NULL,
          sub_id TEXT NOT NULL,
          record_path TEXT NOT NULL,
          PRIMARY KEY (socket_id, sub_id, record_path)
        );

        CREATE TABLE IF NOT EXISTS _live_sockets (
          socket_id TEXT PRIMARY KEY,
          auth_json TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS _vector_entries (
          record_path TEXT NOT NULL,
          collection_path TEXT NOT NULL,
          collection_name TEXT NOT NULL,
          field TEXT NOT NULL,
          dimensions INTEGER NOT NULL,
          metric TEXT NOT NULL,
          vec_blob BLOB NOT NULL,
          PRIMARY KEY (record_path, field)
        );
        CREATE INDEX IF NOT EXISTS idx_vec_col_field ON _vector_entries (collection_path, field);
        CREATE INDEX IF NOT EXISTS idx_vec_cg_field ON _vector_entries (collection_name, field);

        CREATE TABLE IF NOT EXISTS _change_log (
          seq INTEGER PRIMARY KEY,
          collection_path TEXT NOT NULL,
          collection_name TEXT NOT NULL,
          before_json TEXT,
          after_json TEXT,
          ts INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS _usage_outbox (
          event_id TEXT PRIMARY KEY,
          principal_id TEXT,
          session_id TEXT,
          metric TEXT NOT NULL,
          units INTEGER NOT NULL,
          ts INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS _checkpoints (
          checkpoint_id TEXT PRIMARY KEY,
          bookmark TEXT NOT NULL,
          label TEXT,
          snapshot_json TEXT,
          created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS _audit_log (
          id TEXT PRIMARY KEY,
          action TEXT NOT NULL,
          resource_type TEXT NOT NULL,
          resource_id TEXT NOT NULL,
          resource_name TEXT,
          actor_id TEXT,
          actor_type TEXT NOT NULL,
          actor_name TEXT,
          agent_id TEXT,
          agent_name TEXT,
          agent_kind TEXT,
          session_id TEXT,
          source TEXT,
          actor_json TEXT NOT NULL,
          details_json TEXT NOT NULL,
          created_at TEXT NOT NULL,
          ts INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_db_audit_log_ts ON _audit_log (ts DESC, id DESC);
        CREATE INDEX IF NOT EXISTS idx_db_audit_log_action ON _audit_log (action, ts DESC, id DESC);
        CREATE INDEX IF NOT EXISTS idx_db_audit_log_resource ON _audit_log (resource_id, ts DESC, id DESC);
        CREATE INDEX IF NOT EXISTS idx_db_audit_log_actor ON _audit_log (actor_id, ts DESC, id DESC);

        CREATE TABLE IF NOT EXISTS _scheduled_tasks (
          id TEXT PRIMARY KEY,
          kind TEXT NOT NULL,
          run_at INTEGER NOT NULL
        );
      `);
      addMissingColumns(this.ctx.storage.sql, COLUMN_MIGRATIONS);
      // The org this database belongs to was first stored as `tenant_id`.
      this.ctx.storage.sql.exec("UPDATE OR IGNORE _meta SET k = 'org_id' WHERE k = 'tenant_id'");

      // Opt-in FTS5 full-text index table
      try {
        this.ctx.storage.sql.exec(`
          CREATE VIRTUAL TABLE IF NOT EXISTS _fts_entries USING fts5(
            record_path UNINDEXED,
            collection_path UNINDEXED,
            collection_name UNINDEXED,
            field UNINDEXED,
            content,
            tokenize='unicode61'
          );
        `);
        this.ftsAvailable = true;
      } catch {
        this.ftsAvailable = false;
      }
    });
  }

  /* ----------------------------- Metadata & Initialization ----------------------------- */

  private getMetaValue(key: string): string | null {
    const row = this.ctx.storage.sql
      .exec<{ v: string }>("SELECT v FROM _meta WHERE k = ?", key)
      .toArray()[0];
    return row?.v ?? null;
  }

  private setMetaValue(key: string, value: string): void {
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO _meta (k, v) VALUES (?, ?)", key, value);
  }

  private getMetaSync(): DbMeta | null {
    if (!this.getMetaValue("org_id") || !this.getMetaValue("database_id")) return null;
    return this.getMetaOrThrow();
  }

  private getMetaOrThrow(): DbMeta {
    const orgId = this.getMetaValue("org_id");
    const databaseId = this.getMetaValue("database_id");
    if (!orgId || !databaseId) {
      throw new FlamingoError("NOT_FOUND", "Database has not been initialized.");
    }
    return {
      orgId,
      databaseId,
      name: this.getMetaValue("name") ?? databaseId,
      ownerId: this.getMetaValue("owner_id") || null,
      seq: Number(this.getMetaValue("seq") ?? "0"),
      quotaOpsRemaining: Number(this.getMetaValue("quota_ops_remaining") ?? "0"),
      quotaStorageRemaining: Number(this.getMetaValue("quota_storage_remaining") ?? "0"),
      quotaHardLimit: this.getMetaValue("quota_hard_limit") !== "0",
      quotaResetsAt: this.getMetaValue("quota_resets_at") ?? new Date().toISOString(),
      rulesVersion: Number(this.getMetaValue("rules_version") ?? "1"),
    };
  }

  private assertOrg(auth: AuthContext): DbMeta {
    const meta = this.getMetaOrThrow();
    if (auth.orgId !== meta.orgId) {
      throw new FlamingoError(
        "ORG_MISMATCH",
        `Caller org '${auth.orgId}' does not match database owner '${meta.orgId}'.`,
      );
    }
    if (!isAuthenticatedOrgMember(auth)) {
      throw new FlamingoError(
        "UNAUTHENTICATED",
        "A signed-in member of this organization is required to access this database.",
      );
    }
    this.assertNotImportingSync(auth);
    return meta;
  }

  /**
   * While a copy is filling the database, only that copy may touch it: anything else
   * written now could be lost if the copy fails and the database is removed again.
   */
  private assertNotImportingSync(auth: AuthContext | null): void {
    const token = this.getMetaValue("import_token");
    if (token && (auth === null || this.importers.get(auth) !== token)) {
      throw new FlamingoError("VERSION_CONFLICT", "This database is still being filled with a copy.", {
        hint: "Wait a moment and retry: it opens as soon as the copy is complete.",
      });
    }
  }

  /**
   * Where the copy holding `token` stands: still `pending`, `completed` (this database
   * recorded it), `cancelled`, or `unknown` (no record of it here).
   */
  async importState(token: string): Promise<"pending" | "completed" | "cancelled" | "unknown"> {
    const current = this.getMetaValue("import_token");
    if (current === token) return "pending";
    if (current === cancelledImport(token)) return "cancelled";
    if (this.getMetaValue("import_completed") === token) return "completed";
    return "unknown";
  }

  /**
   * Cancel the pending copy holding `token`, atomically: once this returns `true` the
   * database stays closed for good (the copy's own later writes are refused too), so it can be
   * removed without losing anything anyone was told was saved. `false`: it already completed or
   * belongs to another copy.
   */
  async cancelImport(token: string): Promise<boolean> {
    const current = this.getMetaValue("import_token");
    if (current === cancelledImport(token)) return true;
    if (current !== token) return false;
    this.setMetaValue("import_token", cancelledImport(token));
    return true;
  }

  /**
   * The caller as of now: its current database roles and AgentSession binding (this DO holds both;
   * whatever a long-lived capability or socket captured when it authenticated may be stale).
   */
  private hydrateAuth(auth: AuthContext): AuthContext {
    const withRoles = { ...auth, dbRoles: auth.uid ? this.getPrincipalRolesSync(auth.uid) : [] };
    return { ...withRoles, session: this.currentSessionSync(withRoles) };
  }

  /**
   * Re-resolve an AgentSession binding against `_sessions`: owners, developers and admins keep any
   * existing session; everyone else only an active one they are still the agent or a participant
   * of, so rules reading `request.auth.token.flamingo.session` stop admitting removed participants.
   */
  private currentSessionSync(auth: AuthContext): AuthContext["session"] {
    if (!auth.session) return null;
    const live = this.getSessionSync(auth.session.id);
    if (!live) return null;
    const member = auth.uid !== null && (auth.uid === live.agentId || live.participants.includes(auth.uid));
    if (!isDatabaseDeveloper(auth) && !(member && live.status === "active")) return null;
    return { id: live.id, agentId: live.agentId, participants: live.participants, status: live.status };
  }

  async initialize(input: {
    orgId: string;
    databaseId: string;
    name: string;
    ownerId: string | null;
    folderId?: string | null;
    folderName?: string | null;
    copiedFrom?: DatabaseCopyOrigin | null;
    /** Opens the database only once the copy holding this token completes. */
    importToken?: string;
    actorAgent?: ActorAgentContext | null;
    actor?: AuditActor | null;
  }): Promise<{ initialized: true; databaseId: string }> {
    const now = new Date().toISOString();
    const [sealKeyJwk, dbKeypair] = await Promise.all([
      generateAes256SealKey(),
      generateEd25519Keypair(),
    ]);
    this.ctx.storage.transactionSync(() => {
      if (this.getMetaValue("org_id")) return;
      this.setMetaValue("org_id", input.orgId);
      this.setMetaValue("database_id", input.databaseId);
      this.setMetaValue("name", input.name);
      this.setMetaValue("owner_id", input.ownerId ?? "");
      this.setMetaValue("seq", "0");
      this.setMetaValue("quota_ops_remaining", "0");
      this.setMetaValue("quota_storage_remaining", "0");
      this.setMetaValue("quota_hard_limit", "1");
      this.setMetaValue("quota_resets_at", now);
      this.setMetaValue("rules_version", "1");
      this.setMetaValue("index_format", String(INDEX_FORMAT_VERSION));
      if (input.importToken) this.setMetaValue("import_token", input.importToken);
      this.setMetaValue("identity_seal_key_jwk", JSON.stringify(sealKeyJwk));
      this.setMetaValue("db_signing_pub_jwk", JSON.stringify(dbKeypair.publicKeyJwk));
      this.setMetaValue("db_signing_priv_jwk", JSON.stringify(dbKeypair.privateKeyJwk));

      if (input.ownerId) {
        this.ctx.storage.sql.exec(
          "INSERT OR REPLACE INTO _db_roles (principal_id, roles_json, updated_at) VALUES (?, ?, ?)",
          input.ownerId,
          JSON.stringify(["owner", "developer"]),
          now,
        );
      }

      if (input.actorAgent) {
        this.upsertAgentSync(input.actorAgent, now);
      }

      this.ctx.storage.sql.exec(
        "INSERT OR IGNORE INTO _rules (id, bundle_json, version, updated_at) VALUES (1, ?, 1, ?)",
        serializeRulesBundle(defaultRulesBundle()),
        now,
      );

      this.recordAuditSync({
        action: "database.create",
        resourceType: "database",
        resourceId: input.databaseId,
        resourceName: input.name,
        actor: input.actor ?? {
          id: input.ownerId,
          type: input.ownerId ? "user" : "system",
          ...(input.actorAgent
            ? {
                agentId: input.actorAgent.id,
                agentName: input.actorAgent.name,
                agentKind: input.actorAgent.kind,
              }
            : {}),
          source: "system",
        },
        details: {
          ...(input.folderId ? { folderId: input.folderId, folderName: input.folderName ?? null } : {}),
          ...databaseCopyAuditDetails(input.copiedFrom),
        },
        nowIso: now,
      });
    });

    // Request initial quota lease from OrgDO via Workers RPC
    await this.refreshQuotaLease(input.orgId, input.databaseId, DEFAULT_LEASE_OPS);
    return { initialized: true, databaseId: input.databaseId };
  }

  async purgeAllData(): Promise<{
    purged: true;
    returnedOps: number;
    quotaResetsAt: string | null;
  }> {
    const returnedOps = Math.max(
      0,
      Math.floor(Number(this.getMetaValue("quota_ops_remaining") ?? "0") || 0),
    );
    const quotaResetsAt = this.getMetaValue("quota_resets_at");
    const keys = this.ctx.storage.sql
      .exec<{ object_key: string }>("SELECT object_key FROM _assets")
      .toArray()
      .map((r) => r.object_key);
    if (keys.length > 0) {
      await this.env.ASSETS_BUCKET.delete(keys);
    }
    this.ctx.storage.sql.exec(`
      DELETE FROM _records;
      DELETE FROM _index_entries;
      DELETE FROM _vector_entries;
      DELETE FROM _refs;
      DELETE FROM _assets;
      DELETE FROM _sessions;
      DELETE FROM _live_subscriptions;
      DELETE FROM _live_sub_deps;
      DELETE FROM _live_sub_members;
      DELETE FROM _live_sockets;
      DELETE FROM _change_log;
      DELETE FROM _idempotency;
      DELETE FROM _usage_outbox;
      DELETE FROM _db_roles;
      DELETE FROM _db_agents;
      DELETE FROM _rules;
      DELETE FROM _secrets;
      DELETE FROM _api_connections;
      DELETE FROM _secret_requests;
      DELETE FROM _checkpoints;
      DELETE FROM _audit_log;
      DELETE FROM _meta;
    `);
    if (this.ftsAvailable) {
      this.ctx.storage.sql.exec("DELETE FROM _fts_entries");
    }
    this.subRateState.clear();
    this.socketAuthCache.clear();
    this.cachedRules = null;
    return { purged: true, returnedOps, quotaResetsAt };
  }

  /* ----------------------------- Database Add-ons & Active Agents ----------------------------- */

  private upsertAgentSync(agent: ActorAgentContext, nowIso = new Date().toISOString()): void {
    const cleanName = agent.name.trim().slice(0, 80);
    if (isGenericAgentDisplayName(cleanName)) return;
    const handle = slugifyMentionHandle(agent.handle || cleanName);
    this.ctx.storage.sql.exec(
      `INSERT INTO _db_agents (agent_id, name, handle, kind, last_seen_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(agent_id) DO UPDATE SET
         name = excluded.name,
         handle = excluded.handle,
         kind = excluded.kind,
         last_seen_at = excluded.last_seen_at`,
      agent.id,
      cleanName,
      handle,
      agent.kind,
      nowIso,
    );
  }

  private touchAgentFromAuthSync(auth: AuthContext, nowIso = new Date().toISOString()): void {
    if (auth.actorAgent) {
      this.upsertAgentSync(auth.actorAgent, nowIso);
      return;
    }
    if (auth.agent) {
      const name =
        (typeof auth.agent.name === "string" && auth.agent.name.trim()) ||
        (typeof auth.claims.agent_name === "string" && auth.claims.agent_name.trim()) ||
        auth.agent.id;
      this.upsertAgentSync(
        {
          id: auth.agent.id,
          name,
          handle: auth.agent.handle || slugifyMentionHandle(name),
          kind: auth.agent.kind,
        },
        nowIso,
      );
    }
  }

  private listAgentsSync(): DatabaseAgentInfo[] {
    return this.ctx.storage.sql
      .exec<{
        agent_id: string;
        name: string;
        handle: string;
        kind: string;
        last_seen_at: string;
      }>("SELECT agent_id, name, handle, kind, last_seen_at FROM _db_agents ORDER BY last_seen_at DESC LIMIT 25")
      .toArray()
      .filter((r) => !isGenericAgentDisplayName(r.name))
      .map((r) => ({
        id: r.agent_id,
        name: r.name,
        handle: r.handle,
        kind: r.kind === "coding" ? "coding" : "runtime",
        lastSeenAt: r.last_seen_at,
      }));
  }

  async touchAgent(auth: AuthContext): Promise<{ recorded: boolean }> {
    this.assertOrg(auth);
    if (!auth.actorAgent && !auth.agent) return { recorded: false };
    this.touchAgentFromAuthSync(auth);
    return { recorded: true };
  }

  /* ----------------------------- Installed Extensions ----------------------------- */

  async installExtension(
    auth: AuthContext,
    record: InstalledExtensionRecord,
  ): Promise<InstalledExtensionRecord> {
    this.assertOrg(auth);
    this.assertDeveloper(auth, "install database extensions");
    const normalized: InstalledExtensionRecord = { ...record, scope: "database" };
    if (normalized.rules) {
      compileExtensionRules(normalized.id, normalized.rules);
    }
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        `INSERT INTO _db_extensions (extension_id, record_json, installed_at)
         VALUES (?, ?, ?)
         ON CONFLICT(extension_id) DO UPDATE SET
           record_json = excluded.record_json,
           installed_at = excluded.installed_at`,
        normalized.id,
        JSON.stringify(normalized),
        normalized.installedAt,
      );
      this.recordAuditSync({
        action: "extension.install",
        resourceType: "extension",
        resourceId: normalized.id,
        resourceName: normalized.manifest.name,
        actor: this.actorFromAuth(auth),
        details: { version: normalized.version, sha256: normalized.sha256, scope: "database" },
        nowIso: normalized.installedAt,
      });
    });
    this.cachedExtensionRules.delete(normalized.id);
    return normalized;
  }

  async removeExtension(
    auth: AuthContext,
    extensionId: string,
  ): Promise<{ removed: boolean; extensionId: string }> {
    this.assertOrg(auth);
    this.assertDeveloper(auth, "remove database extensions");
    const existing = this.ctx.storage.sql
      .exec<{ extension_id: string }>(
        "SELECT extension_id FROM _db_extensions WHERE extension_id = ?",
        extensionId,
      )
      .toArray();
    if (existing.length === 0) return { removed: false, extensionId };
    const now = new Date().toISOString();
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("DELETE FROM _db_extensions WHERE extension_id = ?", extensionId);
      this.recordAuditSync({
        action: "extension.remove",
        resourceType: "extension",
        resourceId: extensionId,
        resourceName: extensionId,
        actor: this.actorFromAuth(auth),
        details: { scope: "database" },
        nowIso: now,
      });
    });
    this.cachedExtensionRules.delete(extensionId);
    return { removed: true, extensionId };
  }

  listInstalledExtensionsInternal(): InstalledExtensionRecord[] {
    return this.ctx.storage.sql
      .exec<{ record_json: string }>(
        "SELECT record_json FROM _db_extensions ORDER BY installed_at ASC",
      )
      .toArray()
      .map((row) => JSON.parse(row.record_json) as InstalledExtensionRecord);
  }

  async listExtensions(
    auth: AuthContext,
  ): Promise<{ extensions: InstalledExtensionRecord[]; agents: DatabaseAgentInfo[] }> {
    this.assertOrg(auth);
    return {
      extensions: this.listInstalledExtensionsInternal(),
      agents: this.listAgentsSync(),
    };
  }

  async listActors(auth: AuthContext): Promise<DatabaseAgentInfo[]> {
    this.assertOrg(auth);
    return this.listAgentsSync();
  }

  private async ensureExtensionLoaded(meta: DbMeta, path: string): Promise<void> {
    const extId = extensionIdFromPath(path);
    if (!extId) return;
    const local = this.ctx.storage.sql
      .exec<{ extension_id: string }>(
        "SELECT extension_id FROM _db_extensions WHERE extension_id = ?",
        extId,
      )
      .toArray();
    if (local.length > 0) return;
    const now = Date.now();
    if (!this.orgExtensionsCache || now - this.orgExtensionsCache.loadedAt > 5_000) {
      const records = await listOrgExtensions(this.env, meta.orgId);
      this.orgExtensionsCache = { loadedAt: now, records };
    }
  }

  private getInstalledExtensionSync(extensionId: string): InstalledExtensionRecord | null {
    const orgMatch = this.orgExtensionsCache?.records.find((e) => e.id === extensionId);
    if (orgMatch) return orgMatch;
    const row = this.ctx.storage.sql
      .exec<{ record_json: string }>(
        "SELECT record_json FROM _db_extensions WHERE extension_id = ?",
        extensionId,
      )
      .toArray()[0];
    return row ? (JSON.parse(row.record_json) as InstalledExtensionRecord) : null;
  }

  private rulesForPath(path: string): DatabaseRules {
    const extId = extensionIdFromPath(path);
    if (!extId) return this.rules();
    const ext = this.getInstalledExtensionSync(extId);
    if (!ext) {
      // Uninstalled extension namespace: deny all access.
      const empty = compileExtensionRules(extId, "").compiled;
      return new DatabaseRules(empty, { get: (p) => this.getRecordSync(p) }, { bypassDeveloper: false });
    }
    if (!ext.rules) {
      // Installed extension without custom rules.flg: fall back to DB rules.
      return this.rules();
    }
    const cached = this.cachedExtensionRules.get(extId);
    if (cached && cached.sha256 === ext.sha256) {
      return new DatabaseRules(
        cached.compiled,
        { get: (p) => this.getRecordSync(p) },
        { bypassDeveloper: false },
      );
    }
    const compiled = compileExtensionRules(extId, ext.rules).compiled;
    this.cachedExtensionRules.set(extId, { sha256: ext.sha256, compiled });
    return new DatabaseRules(compiled, { get: (p) => this.getRecordSync(p) }, { bypassDeveloper: false });
  }

  async getSiteContext(auth: AuthContext): Promise<{
    agents: DatabaseAgentInfo[];
    currentUser: {
      uid: string | null;
      name: string | null;
      handle: string | null;
      isOwner: boolean;
    };
  }> {
    const meta = this.assertOrg(auth);
    const agents = this.listAgentsSync();
    const hydrated = this.hydrateAuth(auth);
    const displayName = resolveCallerDisplayName(hydrated);
    const isOwner =
      isDatabaseDeveloper(hydrated) || (Boolean(meta.ownerId) && hydrated.uid === meta.ownerId);
    return {
      agents,
      currentUser: {
        uid: hydrated.uid,
        name: displayName,
        handle: displayName ? slugifyMentionHandle(displayName) : null,
        isOwner,
      },
    };
  }

  /**
   * Generic `{ "$actor": "caller" }` inline marker resolution (works in any collection or extension).
   * Stamps a verified caller snapshot `{ id, name, handle, type, isOwner, agentName?, agentHandle? }`.
   */
  private buildCallerActorStamp(meta: DbMeta, hydrated: AuthContext): Record<string, unknown> {
    const displayName = resolveCallerDisplayName(hydrated) ?? hydrated.uid ?? "Member";
    const isOwner =
      isDatabaseDeveloper(hydrated) || (Boolean(meta.ownerId) && hydrated.uid === meta.ownerId);
    const resolvedAgentName =
      hydrated.actorAgent?.name ||
      hydrated.agent?.name ||
      (typeof hydrated.claims.agent_name === "string" && hydrated.claims.agent_name.trim()
        ? hydrated.claims.agent_name.trim()
        : null);
    const agentName =
      resolvedAgentName && !isGenericAgentDisplayName(resolvedAgentName)
        ? resolvedAgentName.slice(0, 80)
        : null;
    const agentHandle = agentName ? slugifyMentionHandle(agentName) : null;
    return {
      id: hydrated.uid ?? "member",
      name: displayName,
      handle: slugifyMentionHandle(displayName),
      type: hydrated.principalType,
      isOwner,
      ...(agentName ? { agentName, agentHandle } : {}),
    };
  }

  private resolveInlineActorMarkers(
    meta: DbMeta,
    hydrated: AuthContext,
    data: Record<string, unknown>,
  ): Record<string, unknown> {
    let stamp: Record<string, unknown> | null = null;
    const getStamp = () => (stamp ??= this.buildCallerActorStamp(meta, hydrated));
    const walk = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(walk);
      if (value && typeof value === "object") {
        const obj = value as Record<string, unknown>;
        const keys = Object.keys(obj);
        if (keys.length === 1 && obj.$actor === "caller") {
          return { ...getStamp() };
        }
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(obj)) out[k] = walk(v);
        return out;
      }
      return value;
    };
    return walk(data) as Record<string, unknown>;
  }

  /* ----------------------------- Cross-Database References ($dbRef) ----------------------------- */

  private async resolveDbRefsForWrite(
    meta: DbMeta,
    data: Record<string, unknown>,
    nowIso: string,
    existingData?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const orgStub = this.env.ORG_DO.getByName(doNames.org(meta.orgId));
    const cache = new Map<string, { orgId: string; databaseId: string; name: string }>();

    // Map existing $dbRef entries by (fieldPath, targetDatabaseId) so an unchanged dangling ref
    // does not block unrelated updates on a record after the target DB is deleted.
    const existingByField = new Map<string, { databaseId: string; orgId: string; name: string }>();
    if (existingData) {
      const collectExisting = (node: unknown, prefix: string): void => {
        if (Array.isArray(node)) {
          for (let i = 0; i < node.length; i++) {
            collectExisting(node[i], prefix ? `${prefix}[${i}]` : `[${i}]`);
          }
          return;
        }
        if (!node || typeof node !== "object") return;
        const obj = node as Record<string, unknown>;
        if (typeof obj.$dbRef === "string" && obj.$dbRef.length > 0) {
          existingByField.set(`${prefix}|${obj.$dbRef}`, {
            databaseId: obj.$dbRef,
            orgId: typeof obj.orgId === "string" ? obj.orgId : meta.orgId,
            name: typeof obj.name === "string" ? obj.name : obj.$dbRef,
          });
          return;
        }
        for (const [k, v] of Object.entries(obj)) {
          collectExisting(v, prefix ? `${prefix}.${k}` : k);
        }
      };
      collectExisting(existingData, "");
    }

    return processDbRefsForWrite(
      data,
      async (ref) => {
        if (ref.targetOrgId && ref.targetOrgId !== meta.orgId) {
          throw new FlamingoError(
            "ORG_MISMATCH",
            `Cross-org $dbRef to org '${ref.targetOrgId}' is not permitted.`,
          );
        }
        const hit = cache.get(ref.targetDatabaseId);
        if (hit) return hit;
        const dbMeta = await orgStub.getDatabaseMeta(ref.targetDatabaseId);
        if (!dbMeta) {
          const prev = existingByField.get(`${ref.fieldPath}|${ref.targetDatabaseId}`);
          if (prev) return prev;
          throw new FlamingoError(
            "NOT_FOUND",
            `Referenced database '${ref.targetDatabaseId}' not found in org '${meta.orgId}'.`,
          );
        }
        const resolved = { orgId: dbMeta.orgId, databaseId: dbMeta.id, name: dbMeta.name };
        cache.set(ref.targetDatabaseId, resolved);
        return resolved;
      },
      nowIso,
    );
  }

  /* ----------------------------- Database-Scoped Roles ----------------------------- */

  private getPrincipalRolesSync(principalId: string): string[] {
    const row = this.ctx.storage.sql
      .exec<{ roles_json: string }>(
        "SELECT roles_json FROM _db_roles WHERE principal_id = ?",
        principalId,
      )
      .toArray()[0];
    return row ? (JSON.parse(row.roles_json) as string[]) : [];
  }

  async getPrincipalRoles(principalId: string): Promise<string[]> {
    return this.getPrincipalRolesSync(principalId);
  }

  async setPrincipalRoles(
    auth: AuthContext,
    principalId: string,
    roles: string[],
  ): Promise<{ principalId: string; roles: string[] }> {
    this.assertOrg(auth);
    const hydrated = this.hydrateAuth(auth);
    if (!isDatabaseDeveloper(hydrated)) {
      throw new FlamingoError(
        "FORBIDDEN_SCOPE",
        "Only a database owner/developer can assign database roles.",
        { details: { requiredRole: "developer" } },
      );
    }
    const cleanRoles = [...new Set(roles.map((r) => r.trim()).filter(Boolean))];
    const now = new Date().toISOString();
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        "INSERT OR REPLACE INTO _db_roles (principal_id, roles_json, updated_at) VALUES (?, ?, ?)",
        principalId,
        JSON.stringify(cleanRoles),
        now,
      );
      this.recordAuditSync({
        action: "role.set",
        resourceType: "role",
        resourceId: principalId,
        resourceName: principalId,
        actor: this.actorFromAuth(hydrated),
        details: { principalId, roles: cleanRoles },
        nowIso: now,
      });
    });
    return { principalId, roles: cleanRoles };
  }

  async listPrincipalRoles(
    auth: AuthContext,
  ): Promise<Array<{ principalId: string; roles: string[] }>> {
    this.assertOrg(auth);
    const hydrated = this.hydrateAuth(auth);
    if (!isDatabaseDeveloper(hydrated)) {
      throw new FlamingoError(
        "FORBIDDEN_SCOPE",
        "Only a database owner/developer can list database roles.",
      );
    }
    return this.ctx.storage.sql
      .exec<{ principal_id: string; roles_json: string }>(
        "SELECT principal_id, roles_json FROM _db_roles ORDER BY principal_id ASC",
      )
      .toArray()
      .map((r) => ({ principalId: r.principal_id, roles: JSON.parse(r.roles_json) as string[] }));
  }

  /* ----------------------------- Quota Leasing & Metering ----------------------------- */

  private async refreshQuotaLease(
    orgId: string,
    databaseId: string,
    requestedOps = DEFAULT_LEASE_OPS,
  ): Promise<void> {
    const orgStub = this.env.ORG_DO.getByName(doNames.org(orgId));
    const lease = await orgStub.requestQuotaLease({ databaseId, requestedOps });
    this.ctx.storage.transactionSync(() => {
      const cur = Number(this.getMetaValue("quota_ops_remaining") ?? "0");
      this.setMetaValue("quota_ops_remaining", String(cur + lease.grantedOps));
      this.setMetaValue("quota_storage_remaining", String(lease.grantedStorageBytes));
      this.setMetaValue("quota_hard_limit", lease.hardLimit ? "1" : "0");
      this.setMetaValue("quota_resets_at", lease.resetsAt);
    });
  }

  private async ensureQuota(meta: DbMeta, neededOps: number): Promise<void> {
    if (meta.quotaOpsRemaining >= neededOps) return;
    await this.refreshQuotaLease(
      meta.orgId,
      meta.databaseId,
      Math.max(DEFAULT_LEASE_OPS, neededOps * 2),
    );
    const updated = this.getMetaOrThrow();
    if (updated.quotaHardLimit && updated.quotaOpsRemaining < neededOps) {
      throw new FlamingoError("QUOTA_EXCEEDED", "Organization operation quota exhausted.", {
        details: {
          metric: "ops",
          remaining: updated.quotaOpsRemaining,
          needed: neededOps,
          scope: "org",
          resetsAt: updated.quotaResetsAt,
        },
      });
    }
  }

  private chargeUsageSync(
    auth: AuthContext,
    metric: UsageMetric,
    units: number,
    deductFromOpLease = true,
  ): number {
    if (units <= 0) return Number(this.getMetaValue("quota_ops_remaining") ?? "0");
    this.ctx.storage.sql.exec(
      `INSERT INTO _usage_outbox (event_id, principal_id, session_id, metric, units, ts)
       VALUES (?, ?, ?, ?, ?, ?)`,
      createId("event"),
      auth.uid,
      auth.session?.id ?? null,
      metric,
      units,
      Date.now(),
    );
    let remaining = Number(this.getMetaValue("quota_ops_remaining") ?? "0");
    if (deductFromOpLease) {
      remaining = Math.max(0, remaining - units);
      this.setMetaValue("quota_ops_remaining", String(remaining));
    }
    this.scheduleTaskSync("usage_flush", Date.now() + USAGE_FLUSH_INTERVAL_MS);
    return remaining;
  }

  async flushUsageOutbox(): Promise<{ flushed: number }> {
    const meta = this.getMetaOrThrow();
    const rows = this.ctx.storage.sql
      .exec<{
        event_id: string;
        principal_id: string | null;
        session_id: string | null;
        metric: string;
        units: number;
        ts: number;
      }>("SELECT * FROM _usage_outbox LIMIT 500")
      .toArray();
    if (rows.length === 0) return { flushed: 0 };

    const events: UsageEvent[] = rows.map((r) => ({
      eventId: r.event_id,
      orgId: meta.orgId,
      databaseId: meta.databaseId,
      principalId: r.principal_id,
      sessionId: r.session_id,
      metric: r.metric as UsageMetric,
      units: r.units,
      ts: r.ts,
    }));

    const orgStub = this.env.ORG_DO.getByName(doNames.org(meta.orgId));
    await orgStub.ingestUsageBatch(events);

    this.ctx.storage.transactionSync(() => {
      for (const r of rows) {
        this.ctx.storage.sql.exec("DELETE FROM _usage_outbox WHERE event_id = ?", r.event_id);
      }
    });
    return { flushed: rows.length };
  }

  /* ----------------------------- Rules & Security Audit ----------------------------- */

  private loadRulesSync(): { version: number; bundle: PreparedRulesBundle } {
    if (this.cachedRules) return this.cachedRules;
    const row = this.ctx.storage.sql
      .exec<{ bundle_json: string; version: number }>(
        "SELECT bundle_json, version FROM _rules WHERE id = 1",
      )
      .toArray()[0];
    if (!row) return { version: 1, bundle: defaultRulesBundle() };
    const prepared = prepareRulesBundle(JSON.parse(row.bundle_json));
    if (!prepared.ok) {
      throw new FlamingoError("INTERNAL_ERROR", "Stored database rules failed to compile.", {
        details: { diagnostics: prepared.diagnostics },
      });
    }
    this.cachedRules = { version: row.version, bundle: prepared.bundle };
    return this.cachedRules;
  }

  /** The active rules bound to this database's documents (for `get()` / `exists()`). */
  private rules(): DatabaseRules {
    const { bundle } = this.loadRulesSync();
    return new DatabaseRules(bundle.compiled, {
      get: (docPath) => this.getRecordSync(docPath),
    });
  }

  private activeRulesBundle(): ActiveRulesBundle {
    const { version, bundle } = this.loadRulesSync();
    return {
      version,
      rules: bundle.source,
      ast: bundle.compiled.ast,
      indexes: bundle.indexes,
      unindexedFields: bundle.unindexedFields,
      fullTextFields: bundle.fullTextFields,
      vectorFields: bundle.vectorFields,
    };
  }

  private assertDeveloper(auth: AuthContext, action: string): AuthContext {
    const hydrated = this.hydrateAuth(auth);
    if (!isDatabaseDeveloper(hydrated)) {
      throw new FlamingoError("FORBIDDEN_SCOPE", `Only a database owner/developer can ${action}.`);
    }
    return hydrated;
  }

  /* ----------------------------- Logs ----------------------------- */

  /** This database's log, newest first (owners and developers: it shows every caller's failures). */
  async queryLogs(auth: AuthContext, input: LogsQueryInput): Promise<LogsQueryResponse> {
    this.assertOrg(auth);
    this.assertDeveloper(auth, "read this database's logs");
    return this.logs.query(input);
  }

  /** Follow this database's log: entries after `afterSeq`, waiting up to `timeoutMs` for one. */
  async watchLogs(auth: AuthContext, input: LogsWatchInput): Promise<LogsWatchResponse> {
    this.assertOrg(auth);
    this.assertDeveloper(auth, "read this database's logs");
    return this.logs.watch(input);
  }

  /** Record the console output and errors a hosted page reported while `auth` (its viewer) used it. */
  async recordPageLogs(auth: AuthContext, input: PageLogInput[]): Promise<{ accepted: number; dropped: number }> {
    this.assertOrg(auth);
    const parsed = PageLogBatchSchema.safeParse(input);
    if (!parsed.success) {
      throw new FlamingoError("INVALID_QUERY", `Invalid page log entries: ${parsed.error.issues[0]?.message ?? "malformed"}.`);
    }
    const stripSandboxUrl = (text: string) =>
      text.replace(/(?:https?:\/\/[^/\s)'"]+)?\/sandbox(?:-ext)?\/[^/\s):'"]+(\/?)/g, (_m, slash: string) => slash || "/");
    const actor = this.actorFromAuth(this.hydrateAuth(auth));
    return this.logs.appendPageEntries(
      auth.uid ?? actor.id ?? "anonymous",
      parsed.data.map((entry) => {
        const cleanMsg = stripSandboxUrl(entry.message);
        const cleanStack = entry.stack ? stripSandboxUrl(entry.stack).slice(0, MAX_LOG_MESSAGE_LENGTH) : undefined;
        return {
          level: entry.level,
          source: "page" as const,
          message: entry.repeat && entry.repeat > 1 ? `${cleanMsg} (×${entry.repeat})` : cleanMsg,
          route: entry.route ?? null,
          actor,
          details: {
            ...(cleanStack ? { stack: cleanStack } : {}),
            ...(entry.repeat && entry.repeat > 1 ? { repeat: entry.repeat } : {}),
          },
        };
      }),
    );
  }

  /**
   * Record an outside API call that failed upstream (the Worker sends it; calls this database
   * refused are logged where they are refused).
   */
  async recordApiFailure(
    auth: AuthContext,
    input: { apiId: string | null; method: string; url: string; status: number | null; message: string; body?: string },
  ): Promise<void> {
    this.assertOrg(auth);
    this.logs.append([
      {
        level: input.status !== null && input.status < 500 ? "warn" : "error",
        source: "api",
        message: input.message,
        code: input.status !== null ? String(input.status) : "UPSTREAM_UNAVAILABLE",
        actor: this.actorFromAuth(auth),
        details: {
          apiId: input.apiId,
          method: input.method,
          url: input.url,
          status: input.status,
          ...(input.body ? { body: input.body.slice(0, MAX_LOG_MESSAGE_LENGTH) } : {}),
        },
      },
    ]);
  }

  /**
   * Log a call someone made that failed (`preserveFlamingoErrors` hook). Static, so it is neither
   * an RPC method nor wrapped itself. Internal calls without a caller, calls to a database that
   * does not exist (logging would create it), and the log's own methods are not logged.
   */
  static logFailedCall(db: DatabaseDO, method: string, args: readonly unknown[], err: unknown): void {
    try {
      const auth = args[0];
      if (!isAuthContext(auth) || UNLOGGED_METHODS.has(method) || !db.getMetaValue("org_id")) return;
      const error = toFlamingoError(err);
      const target = typeof args[1] === "string" ? args[1] : undefined;
      db.logs.append([
        {
          level: error.status >= 500 ? "error" : "warn",
          source: API_METHODS.has(method) ? "api" : "request",
          message: `${method}${target ? ` ${target}` : ""} failed: ${error.message}`,
          code: error.code,
          actor: db.actorFromAuth(auth),
          details: {
            method,
            status: error.status,
            ...(target ? { target } : {}),
            ...(Object.keys(error.details).length > 0 ? { details: error.details } : {}),
          },
        },
      ]);
    } catch {
      // A log that cannot be written must not change the error the caller gets.
    }
  }

  /* ----------------------------- Copies (templates & clones) ----------------------------- */

  /** Manifest for copying this database as a template (the Worker checks template visibility). */
  async exportTemplateManifest(): Promise<DatabaseCopyManifest> {
    const meta = this.getMetaOrThrow();
    this.assertNotImportingSync(null);
    assertTemplateCopyable(this.ctx.storage.sql, meta.databaseId);
    return this.copyManifestSync(meta, "template");
  }

  /**
   * Manifest for cloning this database into `clone` in the same organization. Cloning copies
   * everything, so the caller must be this database's owner/developer; it is audited here.
   */
  async exportCloneManifest(
    auth: AuthContext,
    clone: { databaseId: string; name: string },
  ): Promise<DatabaseCopyManifest> {
    const meta = this.assertOrg(auth);
    const hydrated = this.assertDeveloper(auth, "clone this database");
    this.recordAuditSync({
      action: "database.clone",
      resourceType: "database",
      resourceId: meta.databaseId,
      resourceName: meta.name,
      actor: this.actorFromAuth(hydrated),
      details: { cloneId: clone.databaseId, cloneName: clone.name },
    });
    return this.copyManifestSync(meta, "clone");
  }

  private copyManifestSync(meta: DbMeta, kind: DatabaseCopyKind): DatabaseCopyManifest {
    const records = this.ctx.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM _records").toArray()[0]!.n;
    const { bundle } = this.loadRulesSync();
    return {
      kind,
      sourceOrgId: meta.orgId,
      sourceDatabaseId: meta.databaseId,
      bundle: JSON.parse(serializeRulesBundle(bundle)) as DatabaseRulesBundle,
      extensions: kind === "clone" ? this.listInstalledExtensionsInternal() : [],
      records,
    };
  }

  /** The page after `cursor` of this database's documents, read by a copy being filled from it. */
  async exportCopyPage(cursor: string | null): Promise<DatabaseCopyPage> {
    this.getMetaOrThrow();
    return readCopyPage(this.ctx.storage.sql, cursor);
  }

  /**
   * Fill this (new, empty) database with a copy of the manifest's source: apply its rules bundle
   * (so documents are indexed under its field settings) and extensions, then read the source page
   * by page, copying each page's files in R2 and writing its documents through the normal write
   * path (indexes, refs, search, provenance, quotas). The caller must be this database's
   * owner/developer, and the database opens only once the copy holding `importToken` completes.
   */
  async importCopy(
    auth: AuthContext,
    manifest: DatabaseCopyManifest,
    importToken: string,
  ): Promise<DatabaseCopyResult> {
    if (this.getMetaValue("import_token") !== importToken) {
      throw new FlamingoError("VERSION_CONFLICT", "This database is not waiting for this copy.");
    }
    // This caller (this exact object) is the copy the database is waiting for.
    this.importers.set(auth, importToken);
    try {
      const result = await this.copyFrom(auth, manifest);
      // Open the database, recording the completion, unless the copy was cancelled meanwhile.
      this.ctx.storage.transactionSync(() => {
        if (this.getMetaValue("import_token") !== importToken) {
          throw new FlamingoError("VERSION_CONFLICT", "This copy was cancelled.");
        }
        this.ctx.storage.sql.exec("DELETE FROM _meta WHERE k = 'import_token'");
        this.setMetaValue("import_completed", importToken);
      });
      return result;
    } finally {
      this.importers.delete(auth);
    }
  }

  private async copyFrom(auth: AuthContext, manifest: DatabaseCopyManifest): Promise<DatabaseCopyResult> {
    const meta = this.assertOrg(auth);
    this.assertDeveloper(auth, "fill this database with a copy");
    const existing = this.ctx.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM _records").toArray()[0];
    if (existing && existing.n > 0) {
      throw new FlamingoError("INVALID_QUERY", "Only an empty database can be filled with a copy.");
    }
    await this.rulesApply(auth, manifest.bundle);
    for (const extension of manifest.extensions) {
      await this.installExtension(auth, extension);
    }

    const source = this.env.DATABASE_DO.getByName(doNames.database(manifest.sourceOrgId, manifest.sourceDatabaseId));
    // References to the source itself now mean this copy (re-enriched on write).
    const toThisCopy = (ref: DbRefMarker): DbRefMarker =>
      ref.$dbRef === manifest.sourceDatabaseId ? { $dbRef: meta.databaseId, ...(ref.path ? { path: ref.path } : {}) } : ref;
    const copiedAssets = new Set<string>();
    const result: DatabaseCopyResult = { records: 0, assets: 0, extensions: manifest.extensions.length, clearedIdentities: 0 };
    let cursor: string | null = null;
    do {
      const page: DatabaseCopyPage = await source.exportCopyPage(cursor);
      for (const asset of page.assets) {
        if (copiedAssets.has(asset.id)) continue;
        await this.copyAsset(meta, asset);
        copiedAssets.add(asset.id);
      }
      for (const record of page.records) {
        await this.createRecord(auth, record.collection, mapDbRefs(record.data, toThisCopy), {
          id: record.id,
          _copy: true,
          _deferSiteSync: true,
        });
      }
      result.records += page.records.length;
      result.clearedIdentities += page.clearedIdentities;
      cursor = page.nextCursor;
    } while (cursor !== null);
    result.assets = copiedAssets.size;
    await this.syncSiteSummaryToOrg(meta);
    return result;
  }

  /** Copy a source file into this database's R2 space and register it, unreferenced until written. */
  private async copyAsset(meta: DbMeta, asset: DatabaseCopyAsset): Promise<void> {
    const source = await this.env.ASSETS_BUCKET.get(asset.objectKey);
    if (!source) {
      throw new FlamingoError("NOT_FOUND", `File '${asset.id}' (${asset.filename}) is missing from storage.`);
    }
    const objectKey = buildAssetObjectKey(meta.orgId, meta.databaseId, asset.id);
    // Stream the object (files may be far larger than the Worker's memory).
    const body = new FixedLengthStream(source.size);
    await Promise.all([
      source.body.pipeTo(body.writable),
      this.env.ASSETS_BUCKET.put(objectKey, body.readable, { httpMetadata: { contentType: asset.mimeType } }),
    ]);
    this.ctx.storage.sql.exec(
      `INSERT INTO _assets (id, object_key, status, filename, mime_type, size_bytes, sha256, ref_count, expires_at, orphan_since, created_at)
       VALUES (?, ?, 'committed', ?, ?, ?, ?, 0, NULL, NULL, ?)`,
      asset.id,
      objectKey,
      asset.filename,
      asset.mimeType,
      asset.sizeBytes,
      asset.sha256,
      Date.now(),
    );
  }

  /**
   * Superadmin-only (guarded by the Worker route): run SQL statements against this database's
   * SQLite storage in one transaction, e.g. for manual data maintenance. Returns each statement's rows.
   */
  async superadminExecSql(
    statements: ReadonlyArray<{ sql: string; params?: unknown[] }>,
  ): Promise<{ results: Array<Record<string, unknown>[]> }> {
    const results = this.ctx.storage.transactionSync(() =>
      statements.map(({ sql, params }) =>
        this.ctx.storage.sql.exec<Record<string, SqlStorageValue>>(sql, ...((params ?? []) as SqlStorageValue[])).toArray(),
      ),
    );
    // Rules and their compiled form may have changed underneath the cache.
    this.cachedRules = null;
    return { results };
  }

  async rulesGet(auth: AuthContext): Promise<ActiveRulesBundle> {
    this.assertOrg(auth);
    return this.activeRulesBundle();
  }

  async rulesPlan(auth: AuthContext, bundle: unknown): Promise<RulesPlanResult> {
    this.assertOrg(auth);
    const prepared = prepareRulesBundle(bundle);
    if (!prepared.ok) {
      return { valid: false, diagnostics: prepared.diagnostics, indexCount: 0, unindexedFieldCount: 0 };
    }
    return {
      valid: true,
      diagnostics: [],
      indexCount: prepared.bundle.indexes.length,
      unindexedFieldCount: prepared.bundle.unindexedFields.length,
    };
  }

  async rulesApply(
    auth: AuthContext,
    bundle: unknown,
    opts?: { idempotencyKey?: string },
  ): Promise<{ version: number }> {
    this.assertOrg(auth);
    this.assertDeveloper(auth, "modify database rules");

    const prepared = prepareRulesBundle(bundle);
    if (!prepared.ok) {
      throw new FlamingoError(
        "INVALID_RULES",
        `Rules failed to compile: ${prepared.diagnostics.map(formatDiagnostic).join("; ")}`,
        { details: { diagnostics: prepared.diagnostics } },
      );
    }
    const serialized = serializeRulesBundle(prepared.bundle);
    const reqHash = opts?.idempotencyKey ? await sha256Hex(serialized) : null;
    const now = new Date().toISOString();

    const hydrated = this.hydrateAuth(auth);
    let result: { version: number };
    try {
      result = this.applyRulesBundleSync(
        hydrated,
        prepared.bundle,
        serialized,
        now,
        opts?.idempotencyKey ?? null,
        reqHash,
        this.actorFromAuth(hydrated),
      );
    } catch (err) {
      // The transaction rolled back; the in-memory rules must not outlive it.
      this.cachedRules = null;
      throw err;
    }
    // The new rules are in force; rebuilding indexes for new field settings is separate work, so
    // it can never hold a rules change back. Until it completes, queries scan instead.
    if (!this.indexesCurrentSync()) {
      try {
        this.ctx.storage.transactionSync(() => this.reindexAllRecordsSync());
      } catch (err) {
        console.error("Index rebuild failed; queries keep scanning until the next rules apply.", err);
      }
    }
    return result;
  }

  private applyRulesBundleSync(
    auth: AuthContext,
    next: PreparedRulesBundle,
    serialized: string,
    now: string,
    idempotencyKey: string | null,
    reqHash: string | null,
    actor?: AuditActor | null,
  ): { version: number } {
    return this.ctx.storage.transactionSync(() => {
      if (idempotencyKey && reqHash) {
        const hit = this.checkIdempotencySync<{ version: number }>(auth, idempotencyKey, reqHash);
        if (hit) return hit;
      }
      const cur = this.loadRulesSync();
      const nextVersion = cur.version + 1;
      this.ctx.storage.sql.exec(
        "INSERT OR REPLACE INTO _rules (id, bundle_json, version, updated_at) VALUES (1, ?, ?, ?)",
        serialized,
        nextVersion,
        now,
      );
      this.setMetaValue("rules_version", String(nextVersion));
      this.cachedRules = { version: nextVersion, bundle: next };

      // New field settings make the existing index entries stale (indexes are query candidate
      // sets: a stale one could hide matching documents); queries scan until they are rebuilt.
      const indexSignature = (b: PreparedRulesBundle) =>
        JSON.stringify([b.unindexedFields, b.fullTextFields, b.vectorFields]);
      if (indexSignature(cur.bundle) !== indexSignature(next)) {
        this.ctx.storage.sql.exec("DELETE FROM _meta WHERE k = 'index_format'");
      }

      if (actor) {
        const dbMeta = this.getMetaSync();
        this.recordAuditSync({
          action: "rules.apply",
          resourceType: "rules",
          resourceId: dbMeta?.databaseId ?? "rules",
          resourceName: dbMeta?.name ?? null,
          actor,
          details: {
            version: nextVersion,
            indexesCount: next.indexes.length,
            unindexedFieldsCount: next.unindexedFields.length,
            fullTextFieldsCount: next.fullTextFields.length,
            vectorFieldsCount: next.vectorFields.length,
          },
          nowIso: now,
        });
      }

      const result = { version: nextVersion };
      if (idempotencyKey && reqHash) {
        this.saveIdempotencySync(auth, idempotencyKey, reqHash, result);
      }
      return result;
    });
  }

  /**
   * Simulate a request against the active rules (or a draft `rules` source) with a
   * synthetic caller and document, returning the decision and the evaluated `allow` trace.
   */
  async rulesTest(auth: AuthContext, rawInput: RulesTestInput): Promise<RulesTestResult> {
    const meta = this.assertOrg(auth);
    // Simulations read real documents through get()/exists() for any caller identity, with any
    // draft rules: only those who can already read everything may run them.
    this.assertDeveloper(auth, "simulate Security Rules");
    const parsed = RulesTestInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new FlamingoError(
        "INVALID_QUERY",
        `Invalid rules_test input: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
      );
    }
    const input = parsed.data;
    const docPath = parseDocumentPath(input.path).documentPath;

    let compiled = this.loadRulesSync().bundle.compiled;
    if (input.rules !== undefined) {
      const draft = prepareRulesBundle({ rules: input.rules });
      if (!draft.ok) return { allowed: false, bypass: null, evaluations: [], diagnostics: draft.diagnostics };
      compiled = draft.bundle.compiled;
    }
    const rules = new DatabaseRules(compiled, { get: (p) => this.getRecordSync(p) });

    const simulatedActorAgent: ActorAgentContext | null = (() => {
      const raw = input.auth?.actorAgent;
      if (!raw) return null;
      if (typeof raw === "string") {
        const name = raw.trim();
        const handle = slugifyMentionHandle(name);
        return { id: `mcp_${handle}`, name, handle, kind: "coding" };
      }
      const name = raw.name.trim();
      const handle = slugifyMentionHandle(raw.handle ?? name);
      return { id: raw.id ?? `mcp_${handle}`, name, handle, kind: raw.kind ?? "coding" };
    })();

    const simulated: AuthContext =
      input.auth === undefined
        ? this.hydrateAuth(auth)
        : {
            orgId: meta.orgId,
            principalType: input.auth.principalType,
            uid: input.auth.uid,
            issuer: null,
            member: { id: `mem_${meta.orgId}:${input.auth.uid}`, roles: input.auth.roles, dbGrants: ["*"] },
            dbRoles: input.auth.dbRoles ?? [],
            agent:
              input.auth.principalType === "agent"
                ? {
                    id: input.auth.uid,
                    kind: simulatedActorAgent?.kind ?? "runtime",
                    scopes: [],
                    ...(simulatedActorAgent
                      ? { name: simulatedActorAgent.name, handle: simulatedActorAgent.handle }
                      : {}),
                  }
                : null,
            actorAgent: simulatedActorAgent,
            session: input.auth.session,
            claims:
              input.auth.displayName && input.auth.claims.name === undefined
                ? { name: input.auth.displayName, ...input.auth.claims }
                : input.auth.claims,
            scopes: [],
          };
    const now = new Date();
    const resource = input.resource
      ? {
          id: parseDocumentPath(docPath).id,
          path: docPath,
          data: input.resource.data,
          ownerId: input.resource.ownerId ?? null,
          sessionId: input.resource.sessionId ?? null,
          version: 1,
          createdAt: now.toISOString(),
          updatedAt: now.toISOString(),
        }
      : null;
    const result = rules.authorize({
      method: input.method,
      path: docPath,
      auth: simulated,
      resource,
      requestData: input.requestData ?? null,
      time: now,
      trace: true,
    });
    return { ...result, diagnostics: [] };
  }

  async securityAudit(auth: AuthContext): Promise<SecurityAuditReport> {
    this.assertOrg(auth);
    return runSecurityAudit(this.loadRulesSync().bundle.source);
  }

  async inspectOverview(auth: AuthContext): Promise<DatabaseInspectorOverview> {
    const meta = this.assertOrg(auth);
    const hydrated = this.hydrateAuth(auth);
    const isDev = isDatabaseDeveloper(hydrated);

    const collectionRows = this.ctx.storage.sql
      .exec<{ collection_path: string; cnt: number; last_updated: string }>(
        `SELECT collection_path, COUNT(*) AS cnt, MAX(updated_at) AS last_updated
         FROM _records
         GROUP BY collection_path
         ORDER BY collection_path ASC`,
      )
      .toArray();

    const collections = collectionRows.map((r) => ({
      path: r.collection_path,
      count: Number(r.cnt),
      lastUpdatedAt: r.last_updated,
    }));
    const totalRecords = collections.reduce((acc, c) => acc + c.count, 0);

    // Collect live presence viewers
    const presenceById = new Map<string, PresenceViewer>();
    for (const sock of this.ctx.getWebSockets()) {
      const att = sock.deserializeAttachment() as WsAttachment | null;
      if (!att?.presence) continue;
      const existing = presenceById.get(att.presence.id);
      if (existing) {
        existing.tabs += 1;
        if (att.presence.joinedAt < existing.joinedAt) {
          existing.joinedAt = att.presence.joinedAt;
        }
      } else {
        presenceById.set(att.presence.id, {
          id: att.presence.id,
          uid: att.presence.uid,
          name: att.presence.name,
          initials: att.presence.initials,
          page: att.presence.page,
          tabs: 1,
          joinedAt: att.presence.joinedAt,
        });
      }
    }
    const activePresence = [...presenceById.values()].sort(
      (a, b) => a.joinedAt - b.joinedAt || a.name.localeCompare(b.name),
    );

    const siteSummary = this.computeSiteSummarySync();
    const base: DatabaseInspectorOverview = {
      database: {
        id: meta.databaseId,
        orgId: meta.orgId,
        name: meta.name,
        seq: meta.seq,
        rulesVersion: meta.rulesVersion,
        quotaOpsRemaining: meta.quotaOpsRemaining,
        hasSite: siteSummary.hasSite,
        siteRoute: siteSummary.siteRoute,
      },
      isDeveloper: isDev,
      agents: this.listAgentsSync(),
      totalRecords,
      collections,
      activePresence,
    };

    if (!isDev) {
      return base;
    }

    const roles = this.ctx.storage.sql
      .exec<{ principal_id: string; roles_json: string; updated_at: string }>(
        "SELECT principal_id, roles_json, updated_at FROM _db_roles ORDER BY principal_id ASC",
      )
      .toArray()
      .map((r) => ({
        principalId: r.principal_id,
        roles: JSON.parse(r.roles_json) as string[],
        updatedAt: r.updated_at,
      }));

    const checkpoints = this.ctx.storage.sql
      .exec<{
        checkpoint_id: string;
        bookmark: string;
        label: string | null;
        created_at: string;
      }>(
        "SELECT checkpoint_id, bookmark, label, created_at FROM _checkpoints ORDER BY created_at DESC LIMIT 25",
      )
      .toArray()
      .map((c) => ({
        checkpointId: c.checkpoint_id,
        bookmark: c.bookmark,
        label: c.label,
        createdAt: c.created_at,
      }));

    const assets = this.ctx.storage.sql
      .exec<{
        id: string;
        filename: string;
        mime_type: string;
        size_bytes: number;
        status: string;
        ref_count: number;
        created_at: number;
      }>(
        "SELECT id, filename, mime_type, size_bytes, status, ref_count, created_at FROM _assets ORDER BY created_at DESC LIMIT 50",
      )
      .toArray()
      .map((a) => ({
        id: a.id,
        filename: a.filename,
        mimeType: a.mime_type,
        sizeBytes: Number(a.size_bytes),
        status: a.status,
        refCount: Number(a.ref_count),
        createdAt: Number(a.created_at),
      }));

    const sessions = this.ctx.storage.sql
      .exec<{
        id: string;
        agent_id: string;
        status: string;
        participants_json: string;
        created_at: string;
      }>(
        "SELECT id, agent_id, status, participants_json, created_at FROM _sessions ORDER BY created_at DESC LIMIT 30",
      )
      .toArray()
      .map((s) => ({
        id: s.id,
        agentId: s.agent_id,
        status: s.status,
        participants: JSON.parse(s.participants_json) as string[],
        createdAt: s.created_at,
      }));

    const indexes = this.ctx.storage.sql
      .exec<{ collection_path: string; field: string; entries: number }>(
        `SELECT collection_path, field, COUNT(*) AS entries
         FROM _index_entries
         GROUP BY collection_path, field
         ORDER BY collection_path ASC, entries DESC
         LIMIT 100`,
      )
      .toArray()
      .map((idx) => ({
        collectionPath: idx.collection_path,
        field: idx.field,
        entries: Number(idx.entries),
      }));

    return {
      ...base,
      rules: this.activeRulesBundle(),
      roles,
      checkpoints,
      assets,
      sessions,
      indexes,
    };
  }

  /* ----------------------------- First-Class Agent Sessions (0..N Humans) ----------------------------- */

  async createSession(auth: AuthContext, input: CreateSessionInput): Promise<AgentSessionRecord> {
    this.assertOrg(auth);
    const id = input.id ?? createId("session");
    const now = new Date().toISOString();
    const participants = [...new Set(input.participants ?? [])];
    const metadata = input.metadata ?? {};
    const keypair = await generateEd25519Keypair();

    this.ctx.storage.sql.exec(
      `INSERT INTO _sessions (id, agent_id, participants_json, status, metadata_json, public_key_jwk, private_key_jwk, created_at, updated_at)
       VALUES (?, ?, ?, 'active', ?, ?, ?, ?, ?)`,
      id,
      input.agentId,
      JSON.stringify(participants),
      JSON.stringify(metadata),
      JSON.stringify(keypair.publicKeyJwk),
      JSON.stringify(keypair.privateKeyJwk),
      now,
      now,
    );

    return {
      id,
      agentId: input.agentId,
      participants,
      status: "active",
      metadata,
      publicKeyJwk: keypair.publicKeyJwk as Record<string, unknown>,
      createdAt: now,
      updatedAt: now,
    };
  }

  /** The signed-in org member a socket authenticated as (`null` if missing/invalid). */
  private socketAuth(att: WsAttachment): AuthContext | null {
    const cached = this.socketAuthCache.get(att.socketId);
    if (cached) return cached;
    const row = this.ctx.storage.sql
      .exec<{ auth_json: string }>("SELECT auth_json FROM _live_sockets WHERE socket_id = ?", att.socketId)
      .toArray()[0];
    if (!row) return null;
    const auth = JSON.parse(row.auth_json) as AuthContext;
    if (!isAuthenticatedOrgMember(auth) || auth.orgId !== att.orgId) return null;
    this.socketAuthCache.set(att.socketId, auth);
    return auth;
  }

  /** Whether a caller's verified token has passed its expiration timestamp. */
  private isAuthExpired(auth: AuthContext, nowMs = Date.now()): boolean {
    const expMs =
      typeof auth.expiresAt === "number" && Number.isFinite(auth.expiresAt)
        ? auth.expiresAt
        : typeof auth.claims?.exp === "number" && Number.isFinite(auth.claims.exp)
          ? Math.floor(auth.claims.exp * 1000)
          : null;
    return expMs !== null && expMs <= nowMs;
  }

  /** Persist an updated AuthContext for a live socket in SQLite and memory. */
  private updateSocketAuthSync(socketId: string, auth: AuthContext): void {
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO _live_sockets (socket_id, auth_json, created_at) VALUES (?, ?, ?)",
      socketId,
      JSON.stringify(auth),
      Date.now(),
    );
    this.socketAuthCache.set(socketId, auth);
  }

  /** Reconcile a socket's stored caller against its latest MemberDO roles and database grants. */
  private applyFreshMember(
    raw: AuthContext,
    freshMember: MemberContext | null,
    databaseId: string,
  ):
    | { ok: true; auth: AuthContext; changed: boolean }
    | { ok: false; error: FlamingoError } {
    if (raw.principalType === "service" || !raw.uid) {
      return { ok: true, auth: raw, changed: false };
    }
    if (!freshMember) {
      return {
        ok: false,
        error: new FlamingoError("FORBIDDEN_SCOPE", "You are no longer a member of this organization."),
      };
    }
    if (!freshMember.dbGrants.includes("*") && !freshMember.dbGrants.includes(databaseId)) {
      return {
        ok: false,
        error: new FlamingoError(
          "FORBIDDEN_SCOPE",
          `Principal '${raw.uid}' lacks access grant for database '${databaseId}'.`,
          { details: { databaseId } },
        ),
      };
    }
    const prevRoles = raw.member?.roles ?? [];
    const prevGrants = raw.member?.dbGrants ?? [];
    const changed =
      !raw.member ||
      raw.member.id !== freshMember.id ||
      prevRoles.length !== freshMember.roles.length ||
      prevGrants.length !== freshMember.dbGrants.length ||
      prevRoles.some((r, i) => r !== freshMember.roles[i]) ||
      prevGrants.some((g, i) => g !== freshMember.dbGrants[i]);
    if (!changed) {
      return { ok: true, auth: raw, changed: false };
    }
    return {
      ok: true,
      auth: {
        ...raw,
        member: {
          id: freshMember.id,
          roles: [...freshMember.roles],
          dbGrants: [...freshMember.dbGrants],
        },
      },
      changed: true,
    };
  }

  /** Re-verify a live socket's token expiry, org membership, roles, and database grant via MemberDO. */
  private async refreshSocketMemberAuth(att: WsAttachment, databaseId: string): Promise<AuthContext> {
    const raw = this.socketAuth(att);
    if (!raw) {
      throw new FlamingoError(
        "UNAUTHENTICATED",
        "Realtime connection requires a signed-in member of this organization.",
      );
    }
    if (this.isAuthExpired(raw)) {
      throw new FlamingoError(
        "TOKEN_EXPIRED",
        "Authentication token has expired. Send { op: 'auth', token } with a fresh token to resume.",
      );
    }
    if (raw.principalType !== "service" && raw.uid) {
      const freshMember = await this.env.MEMBER_DO.getByName(
        doNames.member(raw.orgId, raw.uid),
      ).getMemberContext();
      const checked = this.applyFreshMember(raw, freshMember, databaseId);
      if (!checked.ok) throw checked.error;
      if (checked.changed) {
        this.updateSocketAuthSync(att.socketId, checked.auth);
      }
    }
    return this.liveAuth(att);
  }

  /**
   * A socket's caller as of now: current database roles, token expiry, database grant, and
   * AgentSession binding (a long-lived connection must not keep revoked roles or expired tokens).
   */
  private liveAuth(att: WsAttachment): AuthContext {
    const auth = this.socketAuth(att);
    if (!auth) {
      throw new FlamingoError("UNAUTHENTICATED", "Realtime connection requires a signed-in member of this organization.");
    }
    if (this.isAuthExpired(auth)) {
      throw new FlamingoError(
        "TOKEN_EXPIRED",
        "Authentication token has expired. Send { op: 'auth', token } with a fresh token to resume.",
      );
    }
    const meta = this.getMetaSync();
    if (meta) {
      assertDatabaseGrant(auth, meta.databaseId);
    }
    return this.hydrateAuth(auth);
  }

  /** Drop stored callers of sockets that went away without a close event. */
  private pruneDeadSocketsSync(): void {
    const live = new Set<string>();
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as WsAttachment | null;
      if (att) live.add(att.socketId);
    }
    for (const { socket_id } of this.ctx.storage.sql
      .exec<{ socket_id: string }>("SELECT socket_id FROM _live_sockets")
      .toArray()) {
      if (!live.has(socket_id)) {
        this.ctx.storage.sql.exec("DELETE FROM _live_sockets WHERE socket_id = ?", socket_id);
        this.socketAuthCache.delete(socket_id);
      }
    }
  }

  private getSessionSync(sessionId: string): AgentSessionRecord | null {
    const row = this.ctx.storage.sql
      .exec<{
        id: string;
        agent_id: string;
        participants_json: string;
        status: string;
        metadata_json: string;
        public_key_jwk: string;
        created_at: string;
        updated_at: string;
      }>("SELECT id, agent_id, participants_json, status, metadata_json, public_key_jwk, created_at, updated_at FROM _sessions WHERE id = ?", sessionId)
      .toArray()[0];
    if (!row) return null;
    return {
      id: row.id,
      agentId: row.agent_id,
      participants: JSON.parse(row.participants_json) as string[],
      status: row.status as AgentSessionRecord["status"],
      metadata: JSON.parse(row.metadata_json) as Record<string, unknown>,
      publicKeyJwk: JSON.parse(row.public_key_jwk) as Record<string, unknown>,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  /* ----------------------------- Cryptographic `$identity` Sealing & Verification ----------------------------- */

  private getDbCryptoKeysSync(): {
    sealKeyJwk: JsonWebKey;
    dbPubJwk: JsonWebKey;
    dbPrivJwk: JsonWebKey;
  } {
    const sealRaw = this.getMetaValue("identity_seal_key_jwk");
    const pubRaw = this.getMetaValue("db_signing_pub_jwk");
    const privRaw = this.getMetaValue("db_signing_priv_jwk");
    if (!sealRaw || !pubRaw || !privRaw) {
      throw new FlamingoError("INTERNAL_ERROR", "Database identity cryptographic keys are missing.");
    }
    return {
      sealKeyJwk: JSON.parse(sealRaw) as JsonWebKey,
      dbPubJwk: JSON.parse(pubRaw) as JsonWebKey,
      dbPrivJwk: JSON.parse(privRaw) as JsonWebKey,
    };
  }

  private resolveIdentityPublicKeySync(keyId: string): JsonWebKey | null {
    const meta = this.getMetaOrThrow();
    if (keyId === meta.databaseId) {
      return this.getDbCryptoKeysSync().dbPubJwk;
    }
    const ses = this.ctx.storage.sql
      .exec<{ public_key_jwk: string }>("SELECT public_key_jwk FROM _sessions WHERE id = ?", keyId)
      .toArray()[0];
    return ses ? (JSON.parse(ses.public_key_jwk) as JsonWebKey) : null;
  }

  private async mintIdentityForCaller(
    meta: DbMeta,
    auth: AuthContext,
    recordPath: string,
    fieldPath: string,
    requireActiveSession: boolean,
  ): Promise<IdentityValue> {
    const { sealKeyJwk, dbPrivJwk } = this.getDbCryptoKeysSync();

    if (auth.session) {
      const sesRow = this.ctx.storage.sql
        .exec<{
          id: string;
          agent_id: string;
          participants_json: string;
          status: string;
          private_key_jwk: string;
        }>("SELECT id, agent_id, participants_json, status, private_key_jwk FROM _sessions WHERE id = ?", auth.session.id)
        .toArray()[0];
      if (!sesRow || sesRow.status === "closed") {
        throw new FlamingoError(
          "SESSION_FORBIDDEN",
          `AgentSession '${auth.session.id}' is closed or does not exist.`,
        );
      }
      return mintSealedIdentity({
        orgId: meta.orgId,
        databaseId: meta.databaseId,
        recordPath,
        fieldPath,
        sessionId: sesRow.id,
        agentId: sesRow.agent_id,
        actorId: auth.uid,
        actorType: auth.principalType,
        participants: JSON.parse(sesRow.participants_json) as string[],
        keyId: sesRow.id,
        signingPrivateKeyJwk: JSON.parse(sesRow.private_key_jwk) as JsonWebKey,
        sealKeyJwk,
      });
    }

    if (requireActiveSession) {
      throw new FlamingoError(
        "SESSION_FORBIDDEN",
        `Writing a cryptographic $identity field ('${fieldPath}') requires an active AgentSession.`,
        {
          hint: "Pass sessionId / X-Flamingo-Session for an active AgentSession before writing { \"$identity\": true }.",
        },
      );
    }

    // Non-session provenance fallback for automatic `createdBy`/`updatedBy`
    return mintSealedIdentity({
      orgId: meta.orgId,
      databaseId: meta.databaseId,
      recordPath,
      fieldPath,
      sessionId: null,
      agentId: auth.agent?.id ?? null,
      actorId: auth.uid,
      actorType: auth.principalType,
      participants: auth.principalType === "user" && auth.uid ? [auth.uid] : [],
      keyId: meta.databaseId,
      signingPrivateKeyJwk: dbPrivJwk,
      sealKeyJwk,
    });
  }

  private async verifyIdentityCandidate(
    meta: DbMeta,
    identity: IdentityValue,
    recordPath: string,
    fieldPath: string,
  ): Promise<{ valid: boolean; reason?: string; payload?: SealedIdentityPayload }> {
    const { sealKeyJwk } = this.getDbCryptoKeysSync();
    const res = await verifySealedIdentity({
      identity,
      orgId: meta.orgId,
      databaseId: meta.databaseId,
      recordPath,
      fieldPath,
      sealKeyJwk,
      resolvePublicKey: (keyId) => this.resolveIdentityPublicKeySync(keyId),
    });
    if (!res.valid) return { valid: false, reason: res.reason };
    return { valid: true, payload: res.payload };
  }

  async verifyIdentity(
    auth: AuthContext,
    identity: IdentityValue,
    expected?: { path?: string; field?: string },
  ): Promise<{ valid: boolean; reason?: string; payload?: SealedIdentityPayload }> {
    const meta = this.assertOrg(auth);
    const recordPath = expected?.path ?? "";
    const fieldPath = expected?.field ?? "";
    if (!recordPath || !fieldPath) {
      throw new FlamingoError(
        "INVALID_QUERY",
        "verifyIdentity requires expected.path and expected.field to verify AAD record/field binding.",
      );
    }
    const res = await this.verifyIdentityCandidate(meta, identity, recordPath, fieldPath);
    if (!res.valid) {
      return { valid: false, reason: res.reason };
    }
    return {
      valid: true,
      payload: res.payload,
    };
  }

  private hydrateLiveParticipants(record: RecordEnvelope): RecordEnvelope {
    const resolveParticipants = (sessionId: string): string[] | null => {
      const ses = this.getSessionSync(sessionId);
      return ses ? ses.participants : null;
    };
    const hydrateId = (idVal: IdentityValue | null): IdentityValue | null => {
      if (!idVal || !idVal.sessionId) return idVal;
      const live = resolveParticipants(idVal.sessionId);
      return live ? { ...idVal, participants: live } : idVal;
    };
    return {
      ...record,
      createdBy: hydrateId(record.createdBy),
      updatedBy: hydrateId(record.updatedBy),
      data: refreshIdentityParticipants(record.data, resolveParticipants),
    };
  }

  async getSession(auth: AuthContext, sessionId: string): Promise<AgentSessionRecord> {
    this.assertOrg(auth);
    const ses = this.getSessionSync(sessionId);
    if (!ses) throw new FlamingoError("NOT_FOUND", `AgentSession '${sessionId}' not found.`);
    return ses;
  }

  async resolveSessionForCaller(
    sessionId: string,
    callerUid: string | null,
    isAdmin: boolean,
  ): Promise<Pick<AgentSessionRecord, "id" | "agentId" | "participants" | "status">> {
    const ses = this.getSessionSync(sessionId);
    if (!ses) {
      throw new FlamingoError("NOT_FOUND", `AgentSession '${sessionId}' not found.`);
    }
    const allowed =
      isAdmin ||
      (callerUid !== null &&
        (callerUid === ses.agentId || ses.participants.includes(callerUid)));
    if (!allowed) {
      throw new FlamingoError(
        "SESSION_FORBIDDEN",
        `Caller '${callerUid ?? "anonymous"}' is not a participant of session '${sessionId}'.`,
      );
    }
    return {
      id: ses.id,
      agentId: ses.agentId,
      participants: ses.participants,
      status: ses.status,
    };
  }

  async addSessionParticipant(
    auth: AuthContext,
    sessionId: string,
    participantId: string,
  ): Promise<AgentSessionRecord> {
    this.assertOrg(auth);
    const now = new Date().toISOString();
    return this.ctx.storage.transactionSync(() => {
      const ses = this.getSessionSync(sessionId);
      if (!ses) throw new FlamingoError("NOT_FOUND", `AgentSession '${sessionId}' not found.`);
      const next = [...new Set([...ses.participants, participantId])];
      this.ctx.storage.sql.exec(
        "UPDATE _sessions SET participants_json = ?, updated_at = ? WHERE id = ?",
        JSON.stringify(next),
        now,
        sessionId,
      );
      return { ...ses, participants: next, updatedAt: now };
    });
  }

  async removeSessionParticipant(
    auth: AuthContext,
    sessionId: string,
    participantId: string,
  ): Promise<AgentSessionRecord> {
    this.assertOrg(auth);
    const now = new Date().toISOString();
    return this.ctx.storage.transactionSync(() => {
      const ses = this.getSessionSync(sessionId);
      if (!ses) throw new FlamingoError("NOT_FOUND", `AgentSession '${sessionId}' not found.`);
      const next = ses.participants.filter((p) => p !== participantId);
      this.ctx.storage.sql.exec(
        "UPDATE _sessions SET participants_json = ?, updated_at = ? WHERE id = ?",
        JSON.stringify(next),
        now,
        sessionId,
      );
      return { ...ses, participants: next, updatedAt: now };
    });
  }

  async closeSession(auth: AuthContext, sessionId: string): Promise<AgentSessionRecord> {
    this.assertOrg(auth);
    const now = new Date().toISOString();
    return this.ctx.storage.transactionSync(() => {
      const ses = this.getSessionSync(sessionId);
      if (!ses) throw new FlamingoError("NOT_FOUND", `AgentSession '${sessionId}' not found.`);
      this.ctx.storage.sql.exec(
        "UPDATE _sessions SET status = 'closed', updated_at = ? WHERE id = ?",
        now,
        sessionId,
      );
      return { ...ses, status: "closed", updatedAt: now };
    });
  }

  /* ----------------------------- Assets (R2 + aws4fetch) ----------------------------- */

  private getPresigner(): AssetPresigner | null {
    if (
      !this.env.R2_ACCOUNT_ID ||
      !this.env.R2_ACCESS_KEY_ID ||
      !this.env.R2_SECRET_ACCESS_KEY
    ) {
      return null;
    }
    return new AssetPresigner({
      endpoint: `https://${this.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
      bucket: this.env.R2_BUCKET_NAME ?? "flamingo-assets",
      accessKeyId: this.env.R2_ACCESS_KEY_ID,
      secretAccessKey: this.env.R2_SECRET_ACCESS_KEY,
    });
  }

  async createAssetIntent(
    auth: AuthContext,
    req: AssetIntentRequest,
  ): Promise<AssetIntentResponse> {
    const meta = this.assertOrg(auth);
    assertCanStageAssets(auth);
    await this.ensureQuota(meta, 1);

    // Optional per-database SHA-256 deduplication (strictly scoped to this DatabaseDO)
    if (req.sha256) {
      const dup = this.ctx.storage.sql
        .exec<{ id: string }>(
          "SELECT id FROM _assets WHERE sha256 = ? AND status = 'committed' LIMIT 1",
          req.sha256,
        )
        .toArray()[0];
      if (dup) {
        return { assetId: dup.id, status: "deduplicated" };
      }
    }

    const assetId = createId("asset");
    const objectKey = buildAssetObjectKey(meta.orgId, meta.databaseId, assetId);
    const now = Date.now();
    const expiresAt = now + ASSET_STAGING_TTL_MS;

    const presigner = this.getPresigner();
    const signed = presigner
      ? await presigner.presignPut({
          objectKey,
          contentType: req.mimeType,
          contentLength: req.sizeBytes,
          expiresInSeconds: 900,
        })
      : this.env.SESSION_SECRET
        ? await mintAssetUploadUrl(this.env, this.env.PUBLIC_ORIGIN, {
            objectKey,
            mimeType: req.mimeType,
            sizeBytes: req.sizeBytes,
            expiresInSeconds: 900,
          })
        : {
            // Fallback when neither R2 S3 presigning secrets nor SESSION_SECRET are bound
            url: `https://r2.local/${objectKey}`,
            headers: {
              "Content-Type": req.mimeType,
              "Content-Length": String(req.sizeBytes),
            },
            expiresAt: new Date(expiresAt).toISOString(),
          };

    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        `INSERT INTO _assets (id, object_key, status, filename, mime_type, size_bytes, sha256, ref_count, expires_at, orphan_since, created_at)
         VALUES (?, ?, 'staging', ?, ?, ?, ?, 0, ?, NULL, ?)`,
        assetId,
        objectKey,
        req.filename,
        req.mimeType,
        req.sizeBytes,
        req.sha256 ?? null,
        expiresAt,
        now,
      );
      this.scheduleTaskSync("asset_gc", expiresAt);
    });

    return {
      assetId,
      status: "staging",
      uploadUrl: signed.url,
      uploadHeaders: signed.headers,
      expiresAt: signed.expiresAt,
    };
  }

  /** Register a `< 1 MiB` single-step asset already streamed into R2 by the Edge Worker. */
  async registerVerifiedProxyAsset(
    auth: AuthContext,
    input: {
      assetId: string;
      objectKey: string;
      filename: string;
      mimeType: string;
      sizeBytes: number;
      sha256: string;
    },
  ): Promise<{ assetId: string; status: "staged_verified"; sizeBytes: number; sha256: string }> {
    const meta = this.assertOrg(auth);
    assertCanStageAssets(auth);
    await this.ensureQuota(meta, 1);
    const now = Date.now();
    const expiresAt = now + ASSET_STAGING_TTL_MS;

    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        `INSERT INTO _assets (id, object_key, status, filename, mime_type, size_bytes, sha256, ref_count, expires_at, orphan_since, created_at)
         VALUES (?, ?, 'staged_verified', ?, ?, ?, ?, 0, ?, NULL, ?)`,
        input.assetId,
        input.objectKey,
        input.filename,
        input.mimeType,
        input.sizeBytes,
        input.sha256,
        expiresAt,
        now,
      );
      this.chargeUsageSync(auth, "asset.ingress_bytes", input.sizeBytes, false);
      this.scheduleTaskSync("asset_gc", expiresAt);
    });

    return {
      assetId: input.assetId,
      status: "staged_verified",
      sizeBytes: input.sizeBytes,
      sha256: input.sha256,
    };
  }

  /**
   * Read a line slice and/or search matches inside a text-based `$asset` field on a record.
   */
  async readRecordAssetText(
    auth: AuthContext,
    rawInput: ReadRecordAssetInput,
  ): Promise<ReadRecordAssetResult> {
    const meta = this.assertOrg(auth);
    const hydrated = this.hydrateAuth(auth);
    await this.ensureQuota(meta, 1);

    const parsedInput = ReadRecordAssetInputSchema.safeParse(rawInput);
    if (!parsedInput.success) {
      throw new FlamingoError(
        "INVALID_QUERY",
        `Invalid readRecordAssetText input: ${parsedInput.error.issues.map((i) => i.message).join("; ")}`,
      );
    }
    const input = parsedInput.data;
    const parsedPath = parseDocumentPath(input.path);
    const row = this.ctx.storage.sql
      .exec<{
        id: string;
        path: string;
        collection_path: string;
        version: number;
        data_json: string;
        owner_id: string | null;
        session_id: string | null;
        created_by_json: string | null;
        updated_by_json: string | null;
        created_at: string;
        updated_at: string;
      }>("SELECT * FROM _records WHERE path = ?", parsedPath.documentPath)
      .toArray()[0];

    if (!row) {
      throw new FlamingoError("NOT_FOUND", `Record '${parsedPath.documentPath}' not found.`);
    }

    const rec = this.rowToRecord(row);
    this.rules().assertAllowed({ method: "get", path: rec.path, auth: hydrated, resource: rec });

    const assetId = getAssetIdAtField(rec.data, input.field);
    if (!assetId) {
      throw new FlamingoError(
        "INVALID_QUERY",
        `Field '${input.field}' on '${rec.path}' does not hold an accessible { $asset } reference.`,
      );
    }

    const assetRow = this.ctx.storage.sql
      .exec<{
        id: string;
        object_key: string;
        filename: string;
        mime_type: string;
        size_bytes: number;
      }>("SELECT id, object_key, filename, mime_type, size_bytes FROM _assets WHERE id = ?", assetId)
      .toArray()[0];

    if (!assetRow) {
      throw new FlamingoError("NOT_FOUND", `Asset '${assetId}' not found.`);
    }
    if (!isEditableTextMime(assetRow.mime_type)) {
      throw new FlamingoError(
        "INVALID_QUERY",
        `Asset '${assetRow.filename}' (${assetRow.mime_type}) is binary; only text-based assets support text inspection and partial edits.`,
      );
    }
    if (assetRow.size_bytes > MAX_EDITABLE_ASSET_BYTES) {
      throw new FlamingoError(
        "ASSET_TOO_LARGE",
        `Asset '${assetRow.filename}' (${assetRow.size_bytes} bytes) exceeds the 10 MiB limit for partial text operations.`,
      );
    }

    const obj = await this.env.ASSETS_BUCKET.get(assetRow.object_key);
    if (!obj) {
      throw new FlamingoError("NOT_FOUND", `R2 object for asset '${assetId}' is missing.`);
    }
    const text = await obj.text();
    const slice = readAssetTextSlice(text, {
      startLine: input.startLine,
      endLine: input.endLine,
      query: input.query,
      caseSensitive: input.caseSensitive,
    });

    this.chargeUsageSync(hydrated, "op.read", 1);

    return {
      assetId: assetRow.id,
      filename: assetRow.filename,
      mimeType: assetRow.mime_type,
      sizeBytes: assetRow.size_bytes,
      ...slice,
    };
  }

  /**
   * Atomically apply partial find/replace edits to a text-based `$asset` field on a record,
   * upload (or SHA-256 deduplicate) the new immutable R2 object, and swap `{ $asset }` on the
   * record with Security Rules authorization, version checking, ref-counting, and LiveQuery dispatch.
   */
  async editRecordAsset(
    auth: AuthContext,
    rawInput: EditRecordAssetInput,
  ): Promise<EditRecordAssetResult> {
    const meta = this.assertOrg(auth);
    const hydrated = this.hydrateAuth(auth);
    await this.ensureQuota(meta, 2);

    const parsedInput = EditRecordAssetInputSchema.safeParse(rawInput);
    if (!parsedInput.success) {
      throw new FlamingoError(
        "INVALID_QUERY",
        `Invalid editRecordAsset input: ${parsedInput.error.issues.map((i) => i.message).join("; ")}`,
      );
    }
    const input = parsedInput.data;
    const parsedPath = parseDocumentPath(input.path);

    const row = this.ctx.storage.sql
      .exec<{
        id: string;
        path: string;
        collection_path: string;
        version: number;
        data_json: string;
        owner_id: string | null;
        session_id: string | null;
        created_by_json: string | null;
        updated_by_json: string | null;
        created_at: string;
        updated_at: string;
      }>("SELECT * FROM _records WHERE path = ?", parsedPath.documentPath)
      .toArray()[0];

    if (!row) {
      throw new FlamingoError("NOT_FOUND", `Record '${parsedPath.documentPath}' not found.`);
    }
    if (input.ifVersion !== undefined && row.version !== input.ifVersion) {
      throw new FlamingoError(
        "VERSION_CONFLICT",
        `Version mismatch on '${parsedPath.documentPath}': expected v${input.ifVersion}, found v${row.version}.`,
      );
    }

    const existingRec = this.rowToRecord(row);
    // Fail fast before uploading; `updateRecord` re-authorizes with the final document data.
    this.rules().assertAllowed({
      method: "update",
      path: existingRec.path,
      auth: hydrated,
      resource: existingRec,
      requestData: existingRec.data,
    });

    const previousAssetId = getAssetIdAtField(existingRec.data, input.field);
    if (!previousAssetId) {
      throw new FlamingoError(
        "INVALID_QUERY",
        `Field '${input.field}' on '${existingRec.path}' does not hold a { $asset } reference.`,
      );
    }

    const assetRow = this.ctx.storage.sql
      .exec<{
        id: string;
        object_key: string;
        filename: string;
        mime_type: string;
        size_bytes: number;
      }>(
        "SELECT id, object_key, filename, mime_type, size_bytes FROM _assets WHERE id = ?",
        previousAssetId,
      )
      .toArray()[0];

    if (!assetRow) {
      throw new FlamingoError("NOT_FOUND", `Asset '${previousAssetId}' not found.`);
    }
    if (!isEditableTextMime(assetRow.mime_type)) {
      throw new FlamingoError(
        "INVALID_QUERY",
        `Asset '${assetRow.filename}' (${assetRow.mime_type}) is binary; only text-based assets support partial find/replace edits.`,
      );
    }
    if (assetRow.size_bytes > MAX_EDITABLE_ASSET_BYTES) {
      throw new FlamingoError(
        "ASSET_TOO_LARGE",
        `Asset '${assetRow.filename}' (${assetRow.size_bytes} bytes) exceeds the 10 MiB limit for partial text edits.`,
      );
    }

    const obj = await this.env.ASSETS_BUCKET.get(assetRow.object_key);
    if (!obj) {
      throw new FlamingoError("NOT_FOUND", `R2 object for asset '${previousAssetId}' is missing.`);
    }
    const sourceText = await obj.text();
    const { content, replacements } = applyAssetTextEdits(sourceText, input.edits);

    // Lint/validate resulting HTML when partially editing a `flamingo:pages` HTML asset
    await this.validatePageHtmlIfNeeded(existingRec.collection, existingRec.data, {
      ignoreHtmlErrors: input.ignoreHtmlErrors,
      assetText: content,
      mimeType: assetRow.mime_type,
    });

    const newBytes = new TextEncoder().encode(content);
    if (newBytes.byteLength > MAX_EDITABLE_ASSET_BYTES) {
      throw new FlamingoError(
        "ASSET_TOO_LARGE",
        `Edited asset (${newBytes.byteLength} bytes) exceeds the 10 MiB partial-edit limit.`,
      );
    }
    const sha256 = await sha256Hex(newBytes);

    // Deduplicate against an existing committed/verified asset with identical sha256 + mime_type
    const dupRow = this.ctx.storage.sql
      .exec<{ id: string }>(
        `SELECT id FROM _assets
         WHERE sha256 = ? AND mime_type = ? AND status IN ('committed', 'staged_verified')
         LIMIT 1`,
        sha256,
        assetRow.mime_type,
      )
      .toArray()[0];

    let newAssetId: string;
    let deduplicated = false;
    if (dupRow) {
      newAssetId = dupRow.id;
      deduplicated = true;
    } else {
      newAssetId = createId("asset");
      const objectKey = buildAssetObjectKey(meta.orgId, meta.databaseId, newAssetId);
      await this.env.ASSETS_BUCKET.put(objectKey, newBytes, {
        httpMetadata: { contentType: assetRow.mime_type },
      });
      await this.registerVerifiedProxyAsset(hydrated, {
        assetId: newAssetId,
        objectKey,
        filename: assetRow.filename,
        mimeType: assetRow.mime_type,
        sizeBytes: newBytes.byteLength,
        sha256,
      });
    }

    const patch = buildAssetFieldUpdatePatch(existingRec.data, input.field, newAssetId);
    const updatedRecord = await this.updateRecord(auth, existingRec.path, patch, {
      ifVersion: input.ifVersion ?? existingRec.version,
      // Already validated above against `content` (or explicitly overridden by caller)
      ignoreHtmlErrors: true,
    });

    return {
      record: updatedRecord,
      previousAssetId,
      assetId: newAssetId,
      filename: assetRow.filename,
      mimeType: assetRow.mime_type,
      sizeBytes: newBytes.byteLength,
      replacements,
      deduplicated,
    };
  }

  /**
   * Lint and validate HTML pages written to `flamingo:pages` (inline `body` or `$asset`-backed HTML).
   * Rejects with structured diagnostics unless `ignoreHtmlErrors` is explicitly set.
   */
  private async validatePageHtmlIfNeeded(
    collectionPath: string,
    data: Record<string, unknown>,
    opts?: { ignoreHtmlErrors?: boolean; assetText?: string; mimeType?: string },
  ): Promise<void> {
    if (opts?.ignoreHtmlErrors || collectionPath !== RESERVED_PAGES_COLLECTION) return;

    const route = typeof data.route === "string" ? data.route : undefined;
    const contentType = typeof data.contentType === "string" ? data.contentType : undefined;
    if (!isHtmlPage({ contentType, route, mimeType: opts?.mimeType })) return;

    let html: string | null = null;
    if (opts?.assetText !== undefined) {
      html = opts.assetText;
    } else if (typeof data.body === "string") {
      html = data.body;
    } else if (data.asset && typeof data.asset === "object" && !Array.isArray(data.asset)) {
      const assetId = (data.asset as Record<string, unknown>).$asset;
      if (typeof assetId === "string") {
        const assetRow = this.ctx.storage.sql
          .exec<{ object_key: string; size_bytes: number }>(
            "SELECT object_key, size_bytes FROM _assets WHERE id = ?",
            assetId,
          )
          .toArray()[0];
        if (assetRow && assetRow.size_bytes <= MAX_EDITABLE_ASSET_BYTES) {
          const obj = await this.env.ASSETS_BUCKET.get(assetRow.object_key);
          if (obj) html = await obj.text();
        }
      }
    }

    if (html === null) return;
    const lint = lintPageHtml(html);
    if (!lint.valid) {
      throw new FlamingoError(
        "INVALID_QUERY",
        `HTML validation failed for page '${route ?? "(unknown)"}':\n${formatHtmlLintSummary(lint.errors, route)}`,
        {
          details: {
            route: route ?? null,
            errors: lint.errors,
            warnings: lint.warnings,
          },
          hint: "Fix the HTML lint errors above, or pass ignoreHtmlErrors: true (CLI: --no-lint) to override and publish anyway.",
        },
      );
    }
  }

  /** Verify staging assets exist in R2 via native R2 `head()` before committing a record write. */
  private async verifyStagingAssetsInR2(assetIds: string[]): Promise<void> {
    if (assetIds.length === 0) return;
    for (const assetId of assetIds) {
      const row = this.ctx.storage.sql
        .exec<{ id: string; object_key: string; status: string; size_bytes: number }>(
          "SELECT id, object_key, status, size_bytes FROM _assets WHERE id = ?",
          assetId,
        )
        .toArray()[0];

      if (!row) {
        throw new FlamingoError("ASSET_NOT_UPLOADED", `Referenced asset '${assetId}' does not exist.`);
      }
      if (row.status === "committed" || row.status === "staged_verified") {
        continue;
      }
      const head = await this.env.ASSETS_BUCKET.head(row.object_key);
      if (!head) {
        throw new FlamingoError(
          "ASSET_NOT_UPLOADED",
          `Asset '${assetId}' has not been uploaded to R2 yet.`,
          { details: { assetId } },
        );
      }
      if (head.size !== row.size_bytes) {
        throw new FlamingoError(
          "ASSET_NOT_UPLOADED",
          `Asset '${assetId}' size mismatch: expected ${row.size_bytes} bytes, found ${head.size}.`,
          { details: { assetId, expectedBytes: row.size_bytes, actualBytes: head.size } },
        );
      }
    }
  }

  private adjustAssetRefCountsSync(
    auth: AuthContext,
    addedIds: string[],
    removedIds: string[],
  ): void {
    const now = Date.now();
    for (const id of addedIds) {
      const row = this.ctx.storage.sql
        .exec<{ status: string; size_bytes: number; ref_count: number }>(
          "SELECT status, size_bytes, ref_count FROM _assets WHERE id = ?",
          id,
        )
        .toArray()[0];
      if (!row) continue;
      if (row.status === "staging") {
        this.chargeUsageSync(auth, "asset.ingress_bytes", row.size_bytes, false);
      }
      this.ctx.storage.sql.exec(
        "UPDATE _assets SET status = 'committed', ref_count = ref_count + 1, expires_at = NULL, orphan_since = NULL WHERE id = ?",
        id,
      );
    }

    for (const id of removedIds) {
      const row = this.ctx.storage.sql
        .exec<{ ref_count: number }>("SELECT ref_count FROM _assets WHERE id = ?", id)
        .toArray()[0];
      if (!row) continue;
      const nextCount = Math.max(0, row.ref_count - 1);
      if (nextCount === 0) {
        this.ctx.storage.sql.exec(
          "UPDATE _assets SET ref_count = 0, status = 'orphan', orphan_since = ? WHERE id = ?",
          now,
          id,
        );
        this.scheduleTaskSync("asset_gc", now + ASSET_ORPHAN_GRACE_MS);
      } else {
        this.ctx.storage.sql.exec("UPDATE _assets SET ref_count = ? WHERE id = ?", nextCount, id);
      }
    }
  }

  private async expandRecordAssets(
    record: RecordEnvelope,
    auth: AuthContext,
    origin?: string,
  ): Promise<RecordEnvelope> {
    const ids = extractAssetIds(record.data);
    if (ids.length === 0) return record;

    const presigner = this.getPresigner();
    const assetOrigin = origin ?? this.env.PUBLIC_ORIGIN;
    const expandedData = await expandAssetsInData(record.data, async (assetId) => {
      const row = this.ctx.storage.sql
        .exec<{
          id: string;
          object_key: string;
          mime_type: string;
          size_bytes: number;
          sha256: string | null;
        }>("SELECT id, object_key, mime_type, size_bytes, sha256 FROM _assets WHERE id = ?", assetId)
        .toArray()[0];
      if (!row) return null;

      const signed = presigner
        ? await presigner.presignGet({ objectKey: row.object_key, expiresInSeconds: 900 })
        : this.env.SESSION_SECRET
          ? await mintAssetDownloadUrl(this.env, assetOrigin, {
              objectKey: row.object_key,
              mimeType: row.mime_type,
              expiresInSeconds: 900,
            })
          : {
              url: `https://r2.local/${row.object_key}`,
              expiresAt: new Date(Date.now() + 900_000).toISOString(),
            };

      this.chargeUsageSync(auth, "asset.egress_ops", 1, false);
      return {
        $asset: row.id,
        url: signed.url,
        expiresAt: signed.expiresAt,
        sizeBytes: row.size_bytes,
        mimeType: row.mime_type,
        sha256: row.sha256,
      } satisfies ExpandedAsset;
    });

    return { ...record, data: expandedData };
  }

  /* ----------------------------- Record CRUD, Indexing, Refs & Idempotency ----------------------------- */

  private scopedIdempotencyKey(auth: AuthContext, key: string): string {
    return `${JSON.stringify([
      auth.principalType,
      auth.uid ?? "",
      auth.session?.id ?? "",
      auth.extensionId ?? "",
      auth.actorAgent?.id ?? "",
    ])}:${key}`;
  }

  private checkIdempotencySync<T>(auth: AuthContext, key: string, requestHash: string): T | null {
    const storageKey = this.scopedIdempotencyKey(auth, key);
    const row = this.ctx.storage.sql
      .exec<{ request_hash: string; response_json: string; expires_at: number }>(
        "SELECT request_hash, response_json, expires_at FROM _idempotency WHERE key = ?",
        storageKey,
      )
      .toArray()[0];
    if (!row || row.expires_at < Date.now()) return null;
    if (row.request_hash !== requestHash) {
      throw new FlamingoError(
        "IDEMPOTENCY_CONFLICT",
        `Idempotency-Key '${key}' was already used with a different request payload.`,
      );
    }
    return JSON.parse(row.response_json) as T;
  }

  private saveIdempotencySync(
    auth: AuthContext,
    key: string,
    requestHash: string,
    response: unknown,
  ): void {
    const storageKey = this.scopedIdempotencyKey(auth, key);
    const expiresAt = Date.now() + IDEMPOTENCY_TTL_MS;
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO _idempotency (key, request_hash, response_json, expires_at) VALUES (?, ?, ?, ?)",
      storageKey,
      requestHash,
      JSON.stringify(response),
      expiresAt,
    );
    this.scheduleTaskSync("idempotency_gc", expiresAt);
  }

  /**
   * Ensure a caller replaying an idempotent write still holds readback (or current write)
   * authorization for the cached record envelope so revoked access cannot read back prior results.
   */
  private assertIdempotentRecordReplayAllowedSync(
    rules: DatabaseRules,
    auth: AuthContext,
    hit: RecordEnvelope,
    method: "create" | "update",
    current: RecordEnvelope | null,
  ): void {
    const liveResource = current ?? hit;
    if (rules.authorize({ method: "get", path: hit.path, auth, resource: liveResource }).allowed) {
      return;
    }
    const writeAllowed =
      method === "create"
        ? rules.authorize({ method: "create", path: hit.path, auth, resource: null, requestData: hit.data }).allowed
        : rules.authorize({
            method: "update",
            path: hit.path,
            auth,
            resource: liveResource,
            requestData: hit.data,
          }).allowed;
    if (!writeAllowed) {
      rules.assertAllowed({ method: "get", path: hit.path, auth, resource: liveResource });
    }
  }

  /**
   * Per-write processing shared by creates and updates, done before the write transaction:
   * `flamingo:apis` documents need a developer and a valid schema, and `$secret` plaintexts are
   * replaced by markers and encrypted.
   */
  private async prepareDocumentWrite(
    hydrated: AuthContext,
    docPath: string,
    collectionPath: string,
    data: Record<string, unknown>,
    existing: RecordEnvelope | null,
    nowIso: string,
  ): Promise<PreparedDocumentWrite> {
    let rebindsApi = false;
    if (collectionPath === RESERVED_APIS_COLLECTION) {
      this.assertDeveloper(hydrated, `install outside APIs (${RESERVED_APIS_COLLECTION})`);
      const api = parsePageApi(data);
      rebindsApi = existing !== null && apiBinding(parsePageApi(existing.data)) !== apiBinding(api);
      if (rebindsApi && collectSecretRefs(data).size > 0) {
        throw new FlamingoError(
          "INVALID_QUERY",
          `Changing the hosts or OAuth client of outside API '${existing!.id}' requires entering its secrets again: write { "$secret": "<value>" } (or null) for ${[...collectSecretRefs(data).keys()].join(", ")}.`,
        );
      }
    }
    if (isReservedPath(collectionPath)) {
      // Deleting another document must never change a built-in one (pages delete data as viewers).
      const cascading = extractRefs(data).find((r) => r.onDelete === "cascade" || r.onDelete === "nullify");
      if (cascading) {
        throw new FlamingoError(
          "INVALID_QUERY",
          `Documents in ${collectionPath} cannot use $onDelete '${cascading.onDelete}' (field '${cascading.fieldPath}'); use 'none' or 'restrict'.`,
        );
      }
    }
    const plan = planSecretWrites(data, existing?.data ?? null, nowIso);
    return {
      data: plan.data,
      sealedSecrets: await this.secretStore.seal(docPath, plan.writes),
      secretFieldPaths: plan.fieldPaths,
      rebindsApi,
    };
  }

  /** Inside the write transaction: checks needing current state, and storing the document's secrets. */
  private commitDocumentWriteSync(
    docPath: string,
    collectionPath: string,
    prepared: PreparedDocumentWrite,
    nowIso: string,
  ): void {
    if (collectionPath === RESERVED_APIS_COLLECTION) {
      this.pageApis.validateSync(docPath, prepared.data);
      // Connections were authorized for the old destinations: viewers must connect again.
      if (prepared.rebindsApi) this.pageApis.deleteApiSync(parseDocumentPath(docPath).id);
    }
    this.secretStore.storeSync(docPath, prepared.sealedSecrets, prepared.secretFieldPaths, nowIso);
  }

  private rowToRecord(row: {
    id: string;
    path: string;
    collection_path: string;
    version: number;
    data_json: string;
    owner_id: string | null;
    session_id: string | null;
    created_by_json?: string | null;
    updated_by_json?: string | null;
    created_at: string;
    updated_at: string;
  }): RecordEnvelope {
    const rec: RecordEnvelope = {
      id: row.id,
      path: row.path,
      collection: row.collection_path,
      version: row.version,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      ownerId: row.owner_id,
      sessionId: row.session_id,
      createdBy: row.created_by_json ? (JSON.parse(row.created_by_json) as IdentityValue) : null,
      updatedBy: row.updated_by_json ? (JSON.parse(row.updated_by_json) as IdentityValue) : null,
      data: JSON.parse(row.data_json) as Record<string, unknown>,
    };
    return this.hydrateLiveParticipants(rec);
  }

  private getRecordSync(docPath: string): RecordEnvelope | null {
    const row = this.ctx.storage.sql
      .exec<{
        id: string;
        path: string;
        collection_path: string;
        version: number;
        data_json: string;
        owner_id: string | null;
        session_id: string | null;
        created_by_json: string | null;
        updated_by_json: string | null;
        created_at: string;
        updated_at: string;
      }>("SELECT * FROM _records WHERE path = ?", docPath)
      .toArray()[0];
    return row ? this.rowToRecord(row) : null;
  }

  private getUnindexedFieldsForPath(path: string): string[] {
    const { bundle } = this.loadRulesSync();
    // Vector fields are never scalar B-tree indexed.
    return [
      ...new Set([
        ...unindexedFieldsFor(bundle.unindexedFields, path),
        ...Object.keys(vectorFieldsFor(bundle.vectorFields, path)),
      ]),
    ];
  }

  private writeSearchAndVectorIndexesSync(
    collectionPath: string,
    collectionName: string,
    docPath: string,
    data: Record<string, unknown>,
  ): void {
    const { bundle } = this.loadRulesSync();

    // 1. Opt-in Full-Text Search (FTS5)
    if (this.ftsAvailable) {
      this.ctx.storage.sql.exec("DELETE FROM _fts_entries WHERE record_path = ?", docPath);
      for (const field of fullTextFieldsFor(bundle.fullTextFields, docPath)) {
        const text = extractFullTextValue(data, field);
        if (text) {
          this.ctx.storage.sql.exec(
            `INSERT INTO _fts_entries (record_path, collection_path, collection_name, field, content)
             VALUES (?, ?, ?, ?, ?)`,
            docPath,
            collectionPath,
            collectionName,
            field,
            text,
          );
        }
      }
    }

    // 2. Opt-in Vector Similarity Index (Float32 BLOB)
    this.ctx.storage.sql.exec("DELETE FROM _vector_entries WHERE record_path = ?", docPath);
    for (const [field, spec] of Object.entries(vectorFieldsFor(bundle.vectorFields, docPath))) {
      const vec = extractVectorValue(data, field, spec);
      if (vec) {
        const blob = encodeFloat32Vector(vec);
        this.ctx.storage.sql.exec(
          `INSERT OR REPLACE INTO _vector_entries
           (record_path, collection_path, collection_name, field, dimensions, metric, vec_blob)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          docPath,
          collectionPath,
          collectionName,
          field,
          spec.dimensions,
          spec.metric,
          blob,
        );
      }
    }
  }

  /** Whether the index entries were written in the current format (else queries scan instead). */
  private indexesCurrentSync(): boolean {
    return this.getMetaValue("index_format") === String(INDEX_FORMAT_VERSION);
  }

  /**
   * Rebuild the scalar, full-text and vector indexes of every record under the active field
   * settings, a page of records at a time (bodies never all in memory at once).
   */
  private reindexAllRecordsSync(): void {
    this.ctx.storage.sql.exec("DELETE FROM _index_entries");
    if (this.ftsAvailable) {
      this.ctx.storage.sql.exec("DELETE FROM _fts_entries");
    }
    this.ctx.storage.sql.exec("DELETE FROM _vector_entries");

    for (let after = ""; ; ) {
      const rows = this.ctx.storage.sql
        .exec<{ path: string; id: string; collection_path: string; collection_name: string; data_json: string }>(
          "SELECT path, id, collection_path, collection_name, data_json FROM _records WHERE path > ? ORDER BY path LIMIT 25",
          after,
        )
        .toArray();
      if (rows.length === 0) break;
      for (const row of rows) {
        const data = JSON.parse(row.data_json) as Record<string, unknown>;
        this.writeScalarIndexesSync(row.collection_path, row.collection_name, row.id, row.path, data);
        try {
          this.writeSearchAndVectorIndexesSync(row.collection_path, row.collection_name, row.path, data);
        } catch {
          // Ignore records whose existing data does not satisfy a newly added vector schema
        }
      }
      after = rows[rows.length - 1]!.path;
    }
    this.setMetaValue("index_format", String(INDEX_FORMAT_VERSION));
  }

  private writeRecordIndexesAndRefsSync(
    collectionPath: string,
    collectionName: string,
    id: string,
    docPath: string,
    data: Record<string, unknown>,
  ): void {
    this.writeScalarIndexesSync(collectionPath, collectionName, id, docPath, data);
    this.writeSearchAndVectorIndexesSync(collectionPath, collectionName, docPath, data);

    this.ctx.storage.sql.exec("DELETE FROM _refs WHERE from_path = ?", docPath);
    for (const ref of extractRefs(data)) {
      this.ctx.storage.sql.exec(
        "INSERT OR REPLACE INTO _refs (from_path, field_path, to_path, on_delete) VALUES (?, ?, ?, ?)",
        docPath,
        ref.fieldPath,
        ref.targetPath,
        ref.onDelete,
      );
    }
  }

  private writeScalarIndexesSync(
    collectionPath: string,
    collectionName: string,
    id: string,
    docPath: string,
    data: Record<string, unknown>,
  ): void {
    this.ctx.storage.sql.exec("DELETE FROM _index_entries WHERE record_path = ?", docPath);
    const unindexed = this.getUnindexedFieldsForPath(docPath);
    for (const entry of extractIndexEntries(data, unindexed)) {
      this.ctx.storage.sql.exec(
        `INSERT INTO _index_entries (collection_path, collection_name, field, val_type, val_num, val_text, record_id, record_path)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        collectionPath,
        collectionName,
        entry.field,
        entry.valType,
        entry.valNum,
        entry.valText,
        id,
        docPath,
      );
    }
  }

  private recordChangeLogSync(
    collectionPath: string,
    collectionName: string,
    before: RecordEnvelope | null,
    after: RecordEnvelope | null,
  ): number {
    const nextSeq = Number(this.getMetaValue("seq") ?? "0") + 1;
    this.setMetaValue("seq", String(nextSeq));
    this.ctx.storage.sql.exec(
      `INSERT INTO _change_log (seq, collection_path, collection_name, before_json, after_json, ts)
       VALUES (?, ?, ?, ?, ?, ?)`,
      nextSeq,
      collectionPath,
      collectionName,
      before ? JSON.stringify(before) : null,
      after ? JSON.stringify(after) : null,
      Date.now(),
    );
    if (nextSeq % 100 === 0 && nextSeq > CHANGE_LOG_KEEP) {
      this.ctx.storage.sql.exec("DELETE FROM _change_log WHERE seq <= ?", nextSeq - CHANGE_LOG_KEEP);
    }
    return nextSeq;
  }

  async getRecord(auth: AuthContext, rawPath: string): Promise<RecordEnvelope | null> {
    const meta = this.assertOrg(auth);
    const hydrated = this.hydrateAuth(auth);
    const parsed = parseDocumentPath(rawPath);
    await this.ensureExtensionLoaded(meta, parsed.documentPath);
    await this.ensureQuota(meta, 1);

    const rec = this.getRecordSync(parsed.documentPath);
    this.chargeUsageSync(hydrated, "op.read", 1);
    if (!rec) return null;

    this.rulesForPath(parsed.documentPath).assertAllowed({
      method: "get",
      path: parsed.documentPath,
      auth: hydrated,
      resource: rec,
    });
    return this.expandRecordAssets(rec, hydrated);
  }

  async createRecord(
    auth: AuthContext,
    rawCollection: string,
    rawData: Record<string, unknown>,
    opts?: {
      id?: string;
      idempotencyKey?: string;
      ignoreHtmlErrors?: boolean;
      clientMutationId?: string;
      _deferSiteSync?: boolean;
      /** The document is a copy (`importCopy`): it was accepted once, so HTML lint is skipped and
       *  the `$dbRef`s it carries are kept even where their target database is gone. */
      _copy?: boolean;
    },
  ): Promise<RecordEnvelope> {
    const meta = this.assertOrg(auth);
    const hydrated = this.hydrateAuth(auth);
    const col = parseCollectionPath(rawCollection);
    const id = opts?.id ?? createId("record");
    const parsedDoc = parseDocumentPath(`${col.collectionPath}/${id}`);
    await this.ensureExtensionLoaded(meta, parsedDoc.documentPath);
    await this.ensureQuota(meta, 1);

    const nowIso = new Date().toISOString();
    const withActors = this.resolveInlineActorMarkers(meta, hydrated, rawData);
    const withTimestamps = resolveInlineServerTimestamps(withActors, nowIso);
    const withDbRefs = await this.resolveDbRefsForWrite(meta, withTimestamps, nowIso, opts?._copy ? rawData : undefined);
    const withSecretsData = await processIdentityFieldsForWrite(withDbRefs, {
      mintForField: (fieldPath) =>
        this.mintIdentityForCaller(meta, hydrated, parsedDoc.documentPath, fieldPath, true),
      verifyExisting: (candidate, fieldPath) =>
        this.verifyIdentityCandidate(meta, candidate, parsedDoc.documentPath, fieldPath),
    });
    const [createdBy, updatedBy] = await Promise.all([
      this.mintIdentityForCaller(meta, hydrated, parsedDoc.documentPath, "_createdBy", false),
      this.mintIdentityForCaller(meta, hydrated, parsedDoc.documentPath, "_updatedBy", false),
    ]);
    const prepared = await this.prepareDocumentWrite(
      hydrated,
      parsedDoc.documentPath,
      col.collectionPath,
      withSecretsData,
      null,
      nowIso,
    );
    const resolvedData = prepared.data;

    const dataJson = JSON.stringify(resolvedData);
    if (new TextEncoder().encode(dataJson).byteLength > MAX_DOCUMENT_BYTES) {
      throw new FlamingoError("DOCUMENT_TOO_LARGE", "Document JSON exceeds 1 MiB limit.");
    }

    const assetIds = extractAssetIds(resolvedData);
    await this.verifyStagingAssetsInR2(assetIds);
    await this.validatePageHtmlIfNeeded(col.collectionPath, resolvedData, {
      ignoreHtmlErrors: opts?.ignoreHtmlErrors || opts?._copy,
    });

    const reqHash = opts?.idempotencyKey
      ? await sha256Hex(JSON.stringify({ op: "create", col: col.collectionPath, id, rawData }))
      : null;

    const rules = this.rulesForPath(parsedDoc.documentPath);
    const { record, seq, replayed } = this.ctx.storage.transactionSync(() => {
      if (opts?.idempotencyKey && reqHash) {
        const hit = this.checkIdempotencySync<RecordEnvelope>(hydrated, opts.idempotencyKey, reqHash);
        if (hit) {
          const current = this.getRecordSync(hit.path);
          this.assertIdempotentRecordReplayAllowedSync(rules, hydrated, hit, "create", current);
          return { record: hit, seq: 0, replayed: true };
        }
      }

      const existing = this.getRecordSync(parsedDoc.documentPath);
      if (existing) {
        throw new FlamingoError(
          "VERSION_CONFLICT",
          `Document '${parsedDoc.documentPath}' already exists.`,
        );
      }

      rules.assertAllowed({
        method: "create",
        path: parsedDoc.documentPath,
        auth: hydrated,
        resource: null,
        requestData: resolvedData,
        time: new Date(nowIso),
      });

      this.ctx.storage.sql.exec(
        `INSERT INTO _records
         (collection_path, collection_name, id, path, version, data_json, owner_id, session_id, created_by_json, updated_by_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`,
        col.collectionPath,
        col.collectionName,
        id,
        parsedDoc.documentPath,
        dataJson,
        hydrated.uid,
        hydrated.session?.id ?? null,
        JSON.stringify(createdBy),
        JSON.stringify(updatedBy),
        nowIso,
        nowIso,
      );
      this.commitDocumentWriteSync(parsedDoc.documentPath, col.collectionPath, prepared, nowIso);

      this.writeRecordIndexesAndRefsSync(
        col.collectionPath,
        col.collectionName,
        id,
        parsedDoc.documentPath,
        resolvedData,
      );
      this.adjustAssetRefCountsSync(hydrated, assetIds, []);
      this.chargeUsageSync(hydrated, "op.write", 1);
      this.touchAgentFromAuthSync(hydrated, nowIso);

      const created: RecordEnvelope = {
        id,
        path: parsedDoc.documentPath,
        collection: col.collectionPath,
        version: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
        ownerId: hydrated.uid,
        sessionId: hydrated.session?.id ?? null,
        createdBy,
        updatedBy,
        data: resolvedData,
      };
      const nextSeq = this.recordChangeLogSync(col.collectionPath, col.collectionName, null, created);
      this.recordReservedWriteAuditSync(hydrated, col.collectionPath, id, resolvedData, "create", nowIso);
      if (opts?.idempotencyKey && reqHash) {
        this.saveIdempotencySync(hydrated, opts.idempotencyKey, reqHash, created);
      }
      return { record: created, seq: nextSeq, replayed: false };
    });

    if (!replayed) {
      const change: LiveQueryChange = {
        collectionPath: col.collectionPath,
        collectionName: col.collectionName,
        seq,
        before: null,
        after: record,
        ...(opts?.clientMutationId ? { clientMutationId: opts.clientMutationId } : {}),
      };
      // Queued for delivery at the commit, so listeners see changes in `seq` order.
      await this.dispatchLiveQueryChanges([change]);
      if (col.collectionPath === RESERVED_PAGES_COLLECTION && !opts?._deferSiteSync) {
        await this.syncSiteSummaryToOrg(meta);
      }
    }
    const expanded = await this.expandRecordAssets(record, hydrated);
    return seq > 0 ? { ...expanded, commitSeq: seq } : expanded;
  }

  async updateRecord(
    auth: AuthContext,
    rawPath: string,
    patch: Record<string, unknown>,
    opts?: {
      ifVersion?: number;
      idempotencyKey?: string;
      ignoreHtmlErrors?: boolean;
      clientMutationId?: string;
      _deferSiteSync?: boolean;
      /** Runs inside the write transaction (after version checks); throwing aborts the update. */
      _inTransaction?: (current: RecordEnvelope) => void;
    },
  ): Promise<RecordEnvelope> {
    const meta = this.assertOrg(auth);
    const hydrated = this.hydrateAuth(auth);
    const parsedDoc = parseDocumentPath(rawPath);
    await this.ensureExtensionLoaded(meta, parsedDoc.documentPath);
    await this.ensureQuota(meta, 1);

    const existingBefore = this.getRecordSync(parsedDoc.documentPath);
    if (!existingBefore) {
      throw new FlamingoError("NOT_FOUND", `Document '${parsedDoc.documentPath}' not found.`);
    }

    const nowIso = new Date().toISOString();
    const previewPatched = this.resolveInlineActorMarkers(
      meta,
      hydrated,
      applyAtomicPatch(existingBefore.data, patch, nowIso),
    );
    const withDbRefs = await this.resolveDbRefsForWrite(
      meta,
      previewPatched,
      nowIso,
      existingBefore.data,
    );
    const identityResolved = await processIdentityFieldsForWrite(withDbRefs, {
      mintForField: (fieldPath) =>
        this.mintIdentityForCaller(meta, hydrated, parsedDoc.documentPath, fieldPath, true),
      verifyExisting: (candidate, fieldPath) =>
        this.verifyIdentityCandidate(meta, candidate, parsedDoc.documentPath, fieldPath),
    });
    const prepared = await this.prepareDocumentWrite(
      hydrated,
      parsedDoc.documentPath,
      parsedDoc.collectionPath,
      identityResolved,
      existingBefore,
      nowIso,
    );
    const resolvedNextData = prepared.data;
    const updatedBy = await this.mintIdentityForCaller(
      meta,
      hydrated,
      parsedDoc.documentPath,
      "_updatedBy",
      false,
    );
    const previewAssets = extractAssetIds(resolvedNextData);
    await this.verifyStagingAssetsInR2(previewAssets);
    await this.validatePageHtmlIfNeeded(parsedDoc.collectionPath, resolvedNextData, {
      ignoreHtmlErrors: opts?.ignoreHtmlErrors,
    });

    const reqHash = opts?.idempotencyKey
      ? await sha256Hex(
          JSON.stringify({
            op: "update",
            path: parsedDoc.documentPath,
            patch,
            ifVersion: opts.ifVersion,
          }),
        )
      : null;

    const rules = this.rulesForPath(parsedDoc.documentPath);
    const { before, after, seq, replayed } = this.ctx.storage.transactionSync(() => {
      if (opts?.idempotencyKey && reqHash) {
        const hit = this.checkIdempotencySync<RecordEnvelope>(hydrated, opts.idempotencyKey, reqHash);
        if (hit) {
          const current = this.getRecordSync(parsedDoc.documentPath);
          this.assertIdempotentRecordReplayAllowedSync(rules, hydrated, hit, "update", current);
          return { before: null, after: hit, seq: 0, replayed: true };
        }
      }

      const current = this.getRecordSync(parsedDoc.documentPath);
      if (!current) {
        throw new FlamingoError("NOT_FOUND", `Document '${parsedDoc.documentPath}' not found.`);
      }
      opts?._inTransaction?.(current);
      if (opts?.ifVersion !== undefined && current.version !== opts.ifVersion) {
        throw new FlamingoError(
          "VERSION_CONFLICT",
          `Version mismatch on '${parsedDoc.documentPath}': expected ${opts.ifVersion}, found ${current.version}.`,
          { details: { expectedVersion: opts.ifVersion, actualVersion: current.version } },
        );
      }
      // Secrets were planned against the version read before the transaction: if it changed
      // meanwhile (a rotation or removal), committing would restore stale markers.
      // (A deleted and recreated document restarts at version 1: compare its creation too.)
      if (
        (current.version !== existingBefore.version || current.createdAt !== existingBefore.createdAt) &&
        (prepared.secretFieldPaths.length > 0 || collectSecretRefs(current.data).size > 0)
      ) {
        throw new FlamingoError(
          "VERSION_CONFLICT",
          `'${parsedDoc.documentPath}' changed while this update was being prepared; retry it.`,
          { details: { expectedVersion: existingBefore.version, actualVersion: current.version } },
        );
      }

      const nextData = resolvedNextData;
      const nextJson = JSON.stringify(nextData);
      if (new TextEncoder().encode(nextJson).byteLength > MAX_DOCUMENT_BYTES) {
        throw new FlamingoError("DOCUMENT_TOO_LARGE", "Updated document JSON exceeds 1 MiB limit.");
      }

      rules.assertAllowed({
        method: "update",
        path: parsedDoc.documentPath,
        auth: hydrated,
        resource: current,
        requestData: nextData,
        time: new Date(nowIso),
      });

      const nextVersion = current.version + 1;
      this.ctx.storage.sql.exec(
        `UPDATE _records SET version = ?, data_json = ?, updated_by_json = ?, updated_at = ?
         WHERE path = ?`,
        nextVersion,
        nextJson,
        JSON.stringify(updatedBy),
        nowIso,
        parsedDoc.documentPath,
      );
      this.commitDocumentWriteSync(parsedDoc.documentPath, parsedDoc.collectionPath, prepared, nowIso);

      this.writeRecordIndexesAndRefsSync(
        parsedDoc.collectionPath,
        parsedDoc.collectionName,
        parsedDoc.id,
        parsedDoc.documentPath,
        nextData,
      );

      const oldAssets = new Set(extractAssetIds(current.data));
      const newAssets = new Set(extractAssetIds(nextData));
      const added = [...newAssets].filter((a) => !oldAssets.has(a));
      const removed = [...oldAssets].filter((a) => !newAssets.has(a));
      this.adjustAssetRefCountsSync(hydrated, added, removed);
      this.chargeUsageSync(hydrated, "op.write", 1);
      this.touchAgentFromAuthSync(hydrated, nowIso);

      const updated: RecordEnvelope = {
        ...current,
        version: nextVersion,
        updatedAt: nowIso,
        updatedBy,
        data: nextData,
      };
      const nextSeq = this.recordChangeLogSync(
        parsedDoc.collectionPath,
        parsedDoc.collectionName,
        current,
        updated,
      );
      this.recordReservedWriteAuditSync(
        hydrated,
        parsedDoc.collectionPath,
        parsedDoc.id,
        nextData,
        "update",
        nowIso,
      );
      if (opts?.idempotencyKey && reqHash) {
        this.saveIdempotencySync(hydrated, opts.idempotencyKey, reqHash, updated);
      }
      return { before: current, after: updated, seq: nextSeq, replayed: false };
    });

    if (!replayed) {
      const change: LiveQueryChange = {
        collectionPath: parsedDoc.collectionPath,
        collectionName: parsedDoc.collectionName,
        seq,
        before,
        after,
        ...(opts?.clientMutationId ? { clientMutationId: opts.clientMutationId } : {}),
      };
      // Queued for delivery at the commit, so listeners see changes in `seq` order.
      await this.dispatchLiveQueryChanges([change]);
      if (parsedDoc.collectionPath === RESERVED_PAGES_COLLECTION && !opts?._deferSiteSync) {
        await this.syncSiteSummaryToOrg(meta);
      }
    }
    const expanded = await this.expandRecordAssets(after, hydrated);
    return seq > 0 ? { ...expanded, commitSeq: seq } : expanded;
  }

  async deleteRecord(
    auth: AuthContext,
    rawPath: string,
    opts?: { ifVersion?: number; idempotencyKey?: string; clientMutationId?: string; _deferSiteSync?: boolean },
  ): Promise<{ deleted: true; path: string; commitSeq?: number }> {
    const meta = this.assertOrg(auth);
    const hydrated = this.hydrateAuth(auth);
    const parsedDoc = parseDocumentPath(rawPath);
    await this.ensureExtensionLoaded(meta, parsedDoc.documentPath);
    await this.ensureQuota(meta, 1);

    const reqHash = opts?.idempotencyKey
      ? await sha256Hex(
          JSON.stringify({ op: "delete", path: parsedDoc.documentPath, ifVersion: opts.ifVersion }),
        )
      : null;

    const rules = this.rulesForPath(parsedDoc.documentPath);
    const dispatched: Array<{
      colPath: string;
      colName: string;
      seq: number;
      before: RecordEnvelope;
      after: RecordEnvelope | null;
    }> = [];

    const result = this.ctx.storage.transactionSync(() => {
      if (opts?.idempotencyKey && reqHash) {
        const hit = this.checkIdempotencySync<{ deleted: true; path: string }>(
          hydrated,
          opts.idempotencyKey,
          reqHash,
        );
        if (hit) return hit;
      }

      const deleteOneSync = (docPath: string, expectedVersion?: number): void => {
        const existing = this.getRecordSync(docPath);
        if (!existing) {
          throw new FlamingoError("NOT_FOUND", `Document '${docPath}' not found.`);
        }
        if (expectedVersion !== undefined && existing.version !== expectedVersion) {
          throw new FlamingoError("VERSION_CONFLICT", `Version mismatch on '${docPath}'.`, {
            details: { expectedVersion, actualVersion: existing.version },
          });
        }

        rules.assertAllowed({ method: "delete", path: docPath, auth: hydrated, resource: existing });
        const parsedTarget = parseDocumentPath(docPath);
        if (parsedTarget.collectionPath === RESERVED_APIS_COLLECTION) {
          this.assertDeveloper(hydrated, `remove outside APIs (${RESERVED_APIS_COLLECTION})`);
        }

        // Check incoming $ref policies ($onDelete restrict / cascade / nullify)
        const incoming = this.ctx.storage.sql
          .exec<{ from_path: string; on_delete: string }>(
            "SELECT from_path, on_delete FROM _refs WHERE to_path = ?",
            docPath,
          )
          .toArray();

        const restricted = incoming.filter((r) => r.on_delete === "restrict");
        if (restricted.length > 0) {
          throw new FlamingoError(
            "REF_RESTRICTED",
            `Cannot delete '${docPath}' because ${restricted.length} record(s) reference it with $onDelete='restrict'.`,
            { details: { referencingPaths: restricted.map((r) => r.from_path) } },
          );
        }

        // Perform deletion of target
        this.ctx.storage.sql.exec("DELETE FROM _records WHERE path = ?", docPath);
        this.ctx.storage.sql.exec("DELETE FROM _index_entries WHERE record_path = ?", docPath);
        if (this.ftsAvailable) {
          this.ctx.storage.sql.exec("DELETE FROM _fts_entries WHERE record_path = ?", docPath);
        }
        this.ctx.storage.sql.exec("DELETE FROM _vector_entries WHERE record_path = ?", docPath);
        this.ctx.storage.sql.exec("DELETE FROM _refs WHERE from_path = ? OR to_path = ?", docPath, docPath);
        this.secretStore.deleteRecordSync(docPath);
        if (parsedTarget.collectionPath === RESERVED_APIS_COLLECTION) {
          this.pageApis.deleteApiSync(parsedTarget.id);
        }
        this.adjustAssetRefCountsSync(hydrated, [], extractAssetIds(existing.data));
        this.chargeUsageSync(hydrated, "op.delete", 1);

        const seq = this.recordChangeLogSync(
          parsedTarget.collectionPath,
          parsedTarget.collectionName,
          existing,
          null,
        );
        this.recordReservedDeleteAuditSync(hydrated, parsedTarget.collectionPath, parsedTarget.id, existing.data);
        dispatched.push({
          colPath: parsedTarget.collectionPath,
          colName: parsedTarget.collectionName,
          seq,
          before: existing,
          after: null,
        });

        for (const inc of incoming) {
          // Built-in (flamingo:) documents are never changed as a side effect of deleting another
          // document, whatever references they hold (including ones made before this rule).
          if (isReservedPath(inc.from_path)) continue;
          if (inc.on_delete === "cascade" && this.getRecordSync(inc.from_path)) {
            deleteOneSync(inc.from_path);
          } else if (inc.on_delete === "nullify") {
            const refDoc = this.getRecordSync(inc.from_path);
            if (refDoc) {
              const cleaned = nullifyRefsToTarget(refDoc.data, docPath);
              const nowIso = new Date().toISOString();
              this.ctx.storage.sql.exec(
                "UPDATE _records SET version = version + 1, data_json = ?, updated_at = ? WHERE path = ?",
                JSON.stringify(cleaned),
                nowIso,
                inc.from_path,
              );
              const refParsed = parseDocumentPath(inc.from_path);
              this.writeRecordIndexesAndRefsSync(
                refParsed.collectionPath,
                refParsed.collectionName,
                refParsed.id,
                inc.from_path,
                cleaned,
              );
              const updatedRef: RecordEnvelope = {
                ...refDoc,
                version: refDoc.version + 1,
                updatedAt: nowIso,
                data: cleaned,
              };
              const refSeq = this.recordChangeLogSync(
                refParsed.collectionPath,
                refParsed.collectionName,
                refDoc,
                updatedRef,
              );
              dispatched.push({
                colPath: refParsed.collectionPath,
                colName: refParsed.collectionName,
                seq: refSeq,
                before: refDoc,
                after: updatedRef,
              });
            }
          }
        }
      };

      deleteOneSync(parsedDoc.documentPath, opts?.ifVersion);
      const commitSeq = dispatched.reduce((max, item) => Math.max(max, item.seq), this.getMetaOrThrow().seq);
      const out = { deleted: true as const, path: parsedDoc.documentPath, commitSeq };
      if (opts?.idempotencyKey && reqHash) {
        this.saveIdempotencySync(hydrated, opts.idempotencyKey, reqHash, out);
      }
      return out;
    });

    const liveChanges: LiveQueryChange[] = dispatched.map((item, idx) => ({
      collectionPath: item.colPath,
      collectionName: item.colName,
      seq: item.seq,
      before: item.before,
      after: item.after,
      ...(opts?.clientMutationId && idx === dispatched.length - 1
        ? { clientMutationId: opts.clientMutationId }
        : {}),
    }));
    if (liveChanges.length > 0) {
      await this.dispatchLiveQueryChanges(liveChanges);
      if (
        !opts?._deferSiteSync &&
        liveChanges.some((item) => item.collectionPath === RESERVED_PAGES_COLLECTION)
      ) {
        await this.syncSiteSummaryToOrg(meta);
      }
    }
    return result;
  }

  async queryRecords(auth: AuthContext, req: QueryRequest): Promise<QueryResponse> {
    const meta = this.assertOrg(auth);
    const hydrated = this.hydrateAuth(auth);
    await this.ensureExtensionLoaded(meta, req.collection);
    await this.ensureQuota(meta, 1);
    return this.finishQueryPage(hydrated, req, this.queryPageSync(hydrated, req));
  }

  /** Authorize a query and pick its page, synchronously (one consistent view of the database). */
  private queryPageSync(
    hydrated: AuthContext,
    req: QueryRequest,
    onRead?: (docPath: string) => void,
  ): QueryPage {
    const limit = clampQueryLimit(req.limit);
    const { matched, scoreByPath, rowsScanned, indexUsed } = this.findAuthorizedQueryMatchesSync(
      hydrated,
      req,
      onRead,
    );
    const scored = matched.map((rec) => {
      const score = scoreByPath.get(rec.path);
      return score !== undefined ? { ...rec, score } : rec;
    });
    const sorted =
      req.orderBy && req.orderBy.length > 0
        ? sortRecords(scored, req.orderBy)
        : scoreByPath.size > 0
          ? [...scored].sort(
              (a, b) => (b.score ?? -Infinity) - (a.score ?? -Infinity) || a.path.localeCompare(b.path),
            )
          : sortRecords(scored, req.orderBy);
    let startIdx = 0;
    if (req.cursor) {
      const idx = sorted.findIndex((r) => r.path === req.cursor);
      if (idx >= 0) startIdx = idx + 1;
    }

    const pageSlice = sorted.slice(startIdx, startIdx + limit);
    const nextCursor =
      startIdx + limit < sorted.length && pageSlice.length > 0
        ? pageSlice[pageSlice.length - 1]!.path
        : null;
    return { pageSlice, nextCursor, rulesChecked: matched.length, rowsScanned, indexUsed };
  }

  /** Expand a page's assets for the caller and charge the read. */
  private async finishQueryPage(
    hydrated: AuthContext,
    req: QueryRequest,
    page: QueryPage,
    origin?: string,
  ): Promise<QueryResponse> {
    const { pageSlice, nextCursor, rulesChecked, rowsScanned, indexUsed } = page;
    const expanded = await Promise.all(
      pageSlice.map((rec) => this.expandRecordAssets(selectRecordFields(rec, req.select), hydrated, origin)),
    );

    const opsCharged = Math.max(1, expanded.length);
    const quotaRemaining = this.chargeUsageSync(hydrated, "op.read", opsCharged);
    const ops: OperationCounts = {
      read: opsCharged,
      write: 0,
      delete: 0,
      quotaRemaining,
    };

    return {
      records: expanded,
      nextCursor,
      ops,
      ...(req.explain
        ? {
            explain: {
              indexUsed,
              rowsScanned,
              rulesChecked,
              opsCharged,
            },
          }
        : {}),
    };
  }

  /**
   * Find every document a query matches (collection, collection group, subtree, full-text or
   * vector candidates narrowed by `where`) and require `allow list` to hold for all of them
   * (rules are not filters; throws `RULE_DENIED` otherwise).
   */
  private findAuthorizedQueryMatchesSync(
    hydrated: AuthContext,
    req: Pick<
      QueryRequest,
      "collection" | "collectionGroup" | "recursive" | "where" | "search" | "vector" | "orderBy" | "limit"
    >,
    onRead?: (docPath: string) => void,
  ): { matched: RecordEnvelope[]; scoreByPath: Map<string, number>; rowsScanned: number; indexUsed: string } {
    if (req.recursive && req.collectionGroup) {
      throw new FlamingoError(
        "INVALID_QUERY",
        "Cannot combine 'recursive: true' and 'collectionGroup: true' in the same query.",
      );
    }

    let indexUsed = "collection_scan";
    const scoreByPath = new Map<string, number>();

    type RecordRow = {
      id: string;
      path: string;
      collection_path: string;
      version: number;
      data_json: string;
      owner_id: string | null;
      session_id: string | null;
      created_by_json?: string | null;
      updated_by_json?: string | null;
      created_at: string;
      updated_at: string;
    };

    const cleanPrefix = req.collection.replace(/^\/+|\/+$/g, "");
    let candidateRows: RecordRow[];

    if (req.vector) {
      // Opt-in Vector Similarity Search (Float32 BLOB)
      const queryVec = req.vector.values;
      let vecRows: Array<{
        record_path: string;
        dimensions: number;
        metric: string;
        vec_blob: ArrayBuffer;
      }>;
      if (req.recursive) {
        if (cleanPrefix === "*" || !cleanPrefix) {
          vecRows = this.ctx.storage.sql
            .exec<typeof vecRows[number]>(
              "SELECT record_path, dimensions, metric, vec_blob FROM _vector_entries WHERE field = ?",
              req.vector.field,
            )
            .toArray();
        } else {
          vecRows = this.ctx.storage.sql
            .exec<typeof vecRows[number]>(
              "SELECT record_path, dimensions, metric, vec_blob FROM _vector_entries WHERE field = ? AND (record_path = ? OR (record_path >= ? AND record_path < ?))",
              req.vector.field,
              cleanPrefix,
              ...subtreeRange(cleanPrefix),
            )
            .toArray();
        }
      } else if (req.collectionGroup) {
        vecRows = this.ctx.storage.sql
          .exec<typeof vecRows[number]>(
            "SELECT record_path, dimensions, metric, vec_blob FROM _vector_entries WHERE collection_name = ? AND field = ?",
            req.collection,
            req.vector.field,
          )
          .toArray();
      } else {
        const col = parseCollectionPath(req.collection);
        vecRows = this.ctx.storage.sql
          .exec<typeof vecRows[number]>(
            "SELECT record_path, dimensions, metric, vec_blob FROM _vector_entries WHERE collection_path = ? AND field = ?",
            col.collectionPath,
            req.vector.field,
          )
          .toArray();
      }

      const scoredPaths: Array<{ path: string; score: number }> = [];
      for (const vr of vecRows) {
        if (vr.dimensions !== queryVec.length) {
          throw new FlamingoError(
            "INVALID_QUERY",
            `Vector query dimension mismatch on field '${req.vector.field}': expected ${vr.dimensions}, received ${queryVec.length}.`,
            {
              details: {
                field: req.vector.field,
                expectedDimensions: vr.dimensions,
                actualDimensions: queryVec.length,
              },
            },
          );
        }
        const stored = decodeFloat32Vector(vr.vec_blob);
        const metric =
          vr.metric === "dot" || vr.metric === "l2" ? vr.metric : "cosine";
        const score = computeVectorScore(queryVec, stored, metric);
        if (req.vector.minScore !== undefined && score < req.vector.minScore) continue;
        scoredPaths.push({ path: vr.record_path, score });
        scoreByPath.set(vr.record_path, score);
      }

      candidateRows = [];
      for (const sp of scoredPaths) {
        const recRow = this.ctx.storage.sql
          .exec<RecordRow>("SELECT * FROM _records WHERE path = ?", sp.path)
          .toArray()[0];
        if (recRow) candidateRows.push(recRow);
      }
      indexUsed = `idx_vec(${req.vector.field})`;
    } else if (req.search) {
      // Opt-in Full-Text Search (SQLite FTS5 BM25)
      if (!this.ftsAvailable) {
        throw new FlamingoError(
          "INVALID_QUERY",
          "Full-text search (FTS5) is not available in this runtime.",
        );
      }
      const ftsQuery = buildSafeFts5Query(req.search.query);
      if (!ftsQuery) {
        candidateRows = [];
      } else {
        let ftsRows: Array<{ record_path: string; field: string; rank: number }>;
        if (req.recursive) {
          if (cleanPrefix === "*" || !cleanPrefix) {
            ftsRows = this.ctx.storage.sql
              .exec<typeof ftsRows[number]>(
                "SELECT record_path, field, bm25(_fts_entries) AS rank FROM _fts_entries WHERE _fts_entries MATCH ? ORDER BY rank ASC",
                ftsQuery,
              )
              .toArray();
          } else {
            ftsRows = this.ctx.storage.sql
              .exec<typeof ftsRows[number]>(
                "SELECT record_path, field, bm25(_fts_entries) AS rank FROM _fts_entries WHERE _fts_entries MATCH ? AND (record_path = ? OR (record_path >= ? AND record_path < ?)) ORDER BY rank ASC",
                ftsQuery,
                cleanPrefix,
                ...subtreeRange(cleanPrefix),
              )
              .toArray();
          }
        } else if (req.collectionGroup) {
          ftsRows = this.ctx.storage.sql
            .exec<typeof ftsRows[number]>(
              "SELECT record_path, field, bm25(_fts_entries) AS rank FROM _fts_entries WHERE _fts_entries MATCH ? AND collection_name = ? ORDER BY rank ASC",
              ftsQuery,
              req.collection,
            )
            .toArray();
        } else {
          const col = parseCollectionPath(req.collection);
          ftsRows = this.ctx.storage.sql
            .exec<typeof ftsRows[number]>(
              "SELECT record_path, field, bm25(_fts_entries) AS rank FROM _fts_entries WHERE _fts_entries MATCH ? AND collection_path = ? ORDER BY rank ASC",
              ftsQuery,
              col.collectionPath,
            )
            .toArray();
        }

        const fieldFilter = req.search.fields?.length ? new Set(req.search.fields) : null;
        for (const fr of ftsRows) {
          if (fieldFilter && !fieldFilter.has(fr.field)) continue;
          // SQLite bm25() returns negative scores where more negative = better; negate so higher = better
          const positiveScore = -Number(fr.rank);
          const prev = scoreByPath.get(fr.record_path);
          if (prev === undefined || positiveScore > prev) {
            scoreByPath.set(fr.record_path, positiveScore);
          }
        }

        candidateRows = [];
        for (const p of scoreByPath.keys()) {
          const recRow = this.ctx.storage.sql
            .exec<RecordRow>("SELECT * FROM _records WHERE path = ?", p)
            .toArray()[0];
          if (recRow) candidateRows.push(recRow);
        }
      }
      indexUsed = "fts5_bm25";
    } else if (req.recursive) {
      if (cleanPrefix === "*" || !cleanPrefix) {
        candidateRows = this.ctx.storage.sql
          .exec<RecordRow>("SELECT * FROM _records")
          .toArray();
        indexUsed = "subtree_scan(*)";
      } else {
        candidateRows = this.ctx.storage.sql
          .exec<RecordRow>(
            "SELECT * FROM _records WHERE path = ? OR (path >= ? AND path < ?)",
            cleanPrefix,
            ...subtreeRange(cleanPrefix),
          )
          .toArray();
        indexUsed = "idx_records_path_prefix";
      }
    } else if (req.collectionGroup) {
      candidateRows = this.ctx.storage.sql
        .exec<RecordRow>(
          "SELECT * FROM _records WHERE collection_name = ?",
          req.collection,
        )
        .toArray();
      indexUsed = "idx_records_col_name";
    } else {
      const col = parseCollectionPath(req.collection);
      // Fast path: a single-field equality on an indexed data field narrows candidates through the
      // _index_entries B-tree. The index must yield every matching record (a superset is fine:
      // `where` still filters), or a protected match could escape the rules check.
      const eqField = this.findFirstIndexedEq(req.where);
      if (eqField) {
        const valCol = typeof eqField.val === "string" ? "val_text" : "val_num";
        const valType = typeof eqField.val === "number" ? 1 : typeof eqField.val === "boolean" ? 3 : 2;
        const bindVal =
          typeof eqField.val === "boolean"
            ? eqField.val ? 1 : 0
            : typeof eqField.val === "string"
              ? eqField.val.slice(0, MAX_INDEXED_STRING_LENGTH)
              : eqField.val;
        candidateRows = this.ctx.storage.sql
          .exec<RecordRow>(
            `SELECT r.* FROM _records r
             INNER JOIN _index_entries i ON i.record_path = r.path
             WHERE i.collection_path = ? AND i.field = ? AND i.val_type = ? AND i.${valCol} = ?`,
            col.collectionPath,
            eqField.field,
            valType,
            bindVal,
          )
          .toArray();
        indexUsed = `idx_entries_col_field(${eqField.field})`;
      } else {
        candidateRows = this.ctx.storage.sql
          .exec<RecordRow>(
            "SELECT * FROM _records WHERE collection_path = ?",
            col.collectionPath,
          )
          .toArray();
      }
    }

    const matched = candidateRows.map((row) => this.rowToRecord(row)).filter((rec) => matchesWhere(rec, req.where));
    const isPlainCollection = !req.recursive && !req.collectionGroup;
    const collectionPath = isPlainCollection ? parseCollectionPath(req.collection).collectionPath : null;
    this.rulesForPath(req.collection).assertQueryAllowed({
      auth: hydrated,
      scope: collectionPath ?? (cleanPrefix || "*"),
      collectionPath,
      ...(req.collectionGroup
        ? { span: { kind: "group" as const, collectionId: req.collection } }
        : req.recursive
          ? { span: { kind: "subtree" as const, prefix: cleanPrefix || "*" } }
          : {}),
      documents: matched,
      query: { limit: clampQueryLimit(req.limit), orderBy: req.orderBy },
      ...(onRead ? { onRead } : {}),
    });
    return { matched, scoreByPath, rowsScanned: candidateRows.length, indexUsed };
  }

  /** The first `where` equality the scalar index can answer completely, if any. */
  private findFirstIndexedEq(
    where?: Record<string, unknown>,
  ): { field: string; val: string | number | boolean } | null {
    if (!where || !this.indexesCurrentSync()) return null;
    // Fields some documents keep out of the scalar index (unindexed or vector) never qualify.
    const { bundle } = this.loadRulesSync();
    const sometimesUnindexed = new Set([
      ...bundle.unindexedFields.flatMap((spec) => spec.fields),
      ...bundle.vectorFields.flatMap((spec) => Object.keys(spec.fields)),
    ]);
    for (const [k, v] of Object.entries(where)) {
      if (k.startsWith("$") || k.includes(".") || isSystemQueryField(k) || sometimesUnindexed.has(k)) continue;
      if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
        return { field: k, val: v };
      }
      if (v && typeof v === "object" && !Array.isArray(v) && "$eq" in v) {
        const eq = (v as { $eq: unknown }).$eq;
        if (typeof eq === "string" || typeof eq === "number" || typeof eq === "boolean") {
          return { field: k, val: eq };
        }
      }
    }
    return null;
  }

  async batch(
    auth: AuthContext,
    operations: BatchOperation[],
    opts?: { idempotencyKey?: string; ignoreHtmlErrors?: boolean; clientMutationId?: string },
  ): Promise<{ results: unknown[]; commitSeq?: number }> {
    const meta = this.assertOrg(auth);
    if (operations.length === 0 || operations.length > MAX_BATCH_OPS) {
      throw new FlamingoError("INVALID_QUERY", `Batch must contain 1..${MAX_BATCH_OPS} operations.`);
    }
    await this.ensureQuota(meta, operations.length);

    const hydrated = this.hydrateAuth(auth);
    const reqHash = opts?.idempotencyKey
      ? await sha256Hex(JSON.stringify({ op: "batch", operations }))
      : null;

    if (opts?.idempotencyKey && reqHash) {
      const hit = this.checkIdempotencySync<{ results: unknown[]; commitSeq?: number }>(
        hydrated,
        opts.idempotencyKey,
        reqHash,
      );
      if (hit) {
        for (let i = 0; i < operations.length; i++) {
          const opItem = operations[i]!;
          const resItem = hit.results[i];
          if (
            (opItem.op === "create" || opItem.op === "update") &&
            resItem &&
            typeof resItem === "object" &&
            typeof (resItem as RecordEnvelope).path === "string"
          ) {
            const rec = resItem as RecordEnvelope;
            await this.ensureExtensionLoaded(meta, rec.path);
            const current = this.getRecordSync(rec.path);
            this.assertIdempotentRecordReplayAllowedSync(
              this.rulesForPath(rec.path),
              hydrated,
              rec,
              opItem.op,
              current,
            );
          }
        }
        return hit;
      }
    }

    const nowIso = new Date().toISOString();
    const nowDate = new Date(nowIso);
    let touchedPages = false;

    type PreparedBatchOp =
      | {
          op: "create";
          col: ReturnType<typeof parseCollectionPath>;
          id: string;
          path: string;
          createdBy: RecordEnvelope["createdBy"];
          updatedBy: RecordEnvelope["updatedBy"];
          prepared: PreparedDocumentWrite;
          dataJson: string;
          assetIds: string[];
          clientMutationId?: string;
        }
      | {
          op: "update";
          parsedDoc: ReturnType<typeof parseDocumentPath>;
          path: string;
          ifVersion?: number;
          existingBefore: RecordEnvelope;
          updatedBy: RecordEnvelope["updatedBy"];
          prepared: PreparedDocumentWrite;
          dataJson: string;
          clientMutationId?: string;
        }
      | {
          op: "delete";
          parsedDoc: ReturnType<typeof parseDocumentPath>;
          path: string;
          ifVersion?: number;
          clientMutationId?: string;
        };

    // Phase 1: Async preparation (extensions, identity minting, $dbRef, $secret encryption, R2/HTML checks).
    // No SQLite mutations occur until Phase 2's single atomic transactionSync().
    const preparedOps: PreparedBatchOp[] = [];
    const previewState = new Map<string, RecordEnvelope | null>();
    const readPreview = (path: string): RecordEnvelope | null =>
      previewState.has(path) ? previewState.get(path)! : this.getRecordSync(path);

    for (let i = 0; i < operations.length; i++) {
      const opItem = operations[i]!;
      const clientMutationId = i === operations.length - 1 ? opts?.clientMutationId : undefined;
      if (opItem.op === "create") {
        const col = parseCollectionPath(opItem.collection);
        if (col.collectionPath === RESERVED_PAGES_COLLECTION) touchedPages = true;
        const id = opItem.id ?? createId("record");
        const parsedDoc = parseDocumentPath(`${col.collectionPath}/${id}`);
        await this.ensureExtensionLoaded(meta, parsedDoc.documentPath);
        if (readPreview(parsedDoc.documentPath)) {
          throw new FlamingoError(
            "VERSION_CONFLICT",
            `Document '${parsedDoc.documentPath}' already exists.`,
          );
        }

        const withActors = this.resolveInlineActorMarkers(meta, hydrated, opItem.data);
        const withTimestamps = resolveInlineServerTimestamps(withActors, nowIso);
        const withDbRefs = await this.resolveDbRefsForWrite(meta, withTimestamps, nowIso);
        const withSecretsData = await processIdentityFieldsForWrite(withDbRefs, {
          mintForField: (fieldPath) =>
            this.mintIdentityForCaller(meta, hydrated, parsedDoc.documentPath, fieldPath, true),
          verifyExisting: (candidate, fieldPath) =>
            this.verifyIdentityCandidate(meta, candidate, parsedDoc.documentPath, fieldPath),
        });
        const [createdBy, updatedBy] = await Promise.all([
          this.mintIdentityForCaller(meta, hydrated, parsedDoc.documentPath, "_createdBy", false),
          this.mintIdentityForCaller(meta, hydrated, parsedDoc.documentPath, "_updatedBy", false),
        ]);
        const prepared = await this.prepareDocumentWrite(
          hydrated,
          parsedDoc.documentPath,
          col.collectionPath,
          withSecretsData,
          null,
          nowIso,
        );
        const dataJson = JSON.stringify(prepared.data);
        if (new TextEncoder().encode(dataJson).byteLength > MAX_DOCUMENT_BYTES) {
          throw new FlamingoError("DOCUMENT_TOO_LARGE", "Document JSON exceeds 1 MiB limit.");
        }
        const assetIds = extractAssetIds(prepared.data);
        await this.verifyStagingAssetsInR2(assetIds);
        await this.validatePageHtmlIfNeeded(col.collectionPath, prepared.data, {
          ignoreHtmlErrors: opts?.ignoreHtmlErrors,
        });

        previewState.set(parsedDoc.documentPath, {
          id,
          path: parsedDoc.documentPath,
          collection: col.collectionPath,
          version: 1,
          createdAt: nowIso,
          updatedAt: nowIso,
          ownerId: hydrated.uid,
          sessionId: hydrated.session?.id ?? null,
          createdBy,
          updatedBy,
          data: prepared.data,
        });
        preparedOps.push({
          op: "create",
          col,
          id,
          path: parsedDoc.documentPath,
          createdBy,
          updatedBy,
          prepared,
          dataJson,
          assetIds,
          ...(clientMutationId ? { clientMutationId } : {}),
        });
      } else if (opItem.op === "update") {
        const parsedDoc = parseDocumentPath(opItem.path);
        if (parsedDoc.collectionPath === RESERVED_PAGES_COLLECTION) touchedPages = true;
        await this.ensureExtensionLoaded(meta, parsedDoc.documentPath);
        const existingBefore = readPreview(parsedDoc.documentPath);
        if (!existingBefore) {
          throw new FlamingoError("NOT_FOUND", `Document '${parsedDoc.documentPath}' not found.`);
        }

        const previewPatched = this.resolveInlineActorMarkers(
          meta,
          hydrated,
          applyAtomicPatch(existingBefore.data, opItem.data, nowIso),
        );
        const withDbRefs = await this.resolveDbRefsForWrite(
          meta,
          previewPatched,
          nowIso,
          existingBefore.data,
        );
        const identityResolved = await processIdentityFieldsForWrite(withDbRefs, {
          mintForField: (fieldPath) =>
            this.mintIdentityForCaller(meta, hydrated, parsedDoc.documentPath, fieldPath, true),
          verifyExisting: (candidate, fieldPath) =>
            this.verifyIdentityCandidate(meta, candidate, parsedDoc.documentPath, fieldPath),
        });
        const prepared = await this.prepareDocumentWrite(
          hydrated,
          parsedDoc.documentPath,
          parsedDoc.collectionPath,
          identityResolved,
          existingBefore,
          nowIso,
        );
        const updatedBy = await this.mintIdentityForCaller(
          meta,
          hydrated,
          parsedDoc.documentPath,
          "_updatedBy",
          false,
        );
        const dataJson = JSON.stringify(prepared.data);
        if (new TextEncoder().encode(dataJson).byteLength > MAX_DOCUMENT_BYTES) {
          throw new FlamingoError("DOCUMENT_TOO_LARGE", "Updated document JSON exceeds 1 MiB limit.");
        }
        const previewAssets = extractAssetIds(prepared.data);
        await this.verifyStagingAssetsInR2(previewAssets);
        await this.validatePageHtmlIfNeeded(parsedDoc.collectionPath, prepared.data, {
          ignoreHtmlErrors: opts?.ignoreHtmlErrors,
        });

        previewState.set(parsedDoc.documentPath, {
          ...existingBefore,
          version: existingBefore.version + 1,
          updatedAt: nowIso,
          updatedBy,
          data: prepared.data,
        });
        preparedOps.push({
          op: "update",
          parsedDoc,
          path: parsedDoc.documentPath,
          ifVersion: opItem.ifVersion,
          existingBefore,
          updatedBy,
          prepared,
          dataJson,
          ...(clientMutationId ? { clientMutationId } : {}),
        });
      } else {
        const parsedDoc = parseDocumentPath(opItem.path);
        if (parsedDoc.collectionPath === RESERVED_PAGES_COLLECTION) touchedPages = true;
        await this.ensureExtensionLoaded(meta, parsedDoc.documentPath);
        const existingBefore = readPreview(parsedDoc.documentPath);
        if (!existingBefore) {
          throw new FlamingoError("NOT_FOUND", `Document '${parsedDoc.documentPath}' not found.`);
        }
        previewState.set(parsedDoc.documentPath, null);
        preparedOps.push({
          op: "delete",
          parsedDoc,
          path: parsedDoc.documentPath,
          ifVersion: opItem.ifVersion,
          ...(clientMutationId ? { clientMutationId } : {}),
        });
      }
    }

    // Phase 2: Atomic validation, cross-op Security Rules authorization (`getAfter` sees all ops
    // in the batch regardless of input order), and SQLite commit inside one transactionSync().
    const txOut = this.ctx.storage.transactionSync(() => {
      if (opts?.idempotencyKey && reqHash) {
        const hit = this.checkIdempotencySync<{ results: unknown[]; commitSeq?: number }>(
          hydrated,
          opts.idempotencyKey,
          reqHash,
        );
        if (hit) {
          for (let i = 0; i < operations.length; i++) {
            const opItem = operations[i]!;
            const resItem = hit.results[i];
            if (
              (opItem.op === "create" || opItem.op === "update") &&
              resItem &&
              typeof resItem === "object" &&
              typeof (resItem as RecordEnvelope).path === "string"
            ) {
              const rec = resItem as RecordEnvelope;
              const current = this.getRecordSync(rec.path);
              this.assertIdempotentRecordReplayAllowedSync(
                this.rulesForPath(rec.path),
                hydrated,
                rec,
                opItem.op,
                current,
              );
            }
          }
          return { replayed: true as const, out: hit, changes: [] as LiveQueryChange[] };
        }
      }

      const batchBefore = new Map<string, RecordEnvelope | null>();
      const batchAfter = new Map<string, RecordEnvelope | null>();
      const getCurrent = (docPath: string): RecordEnvelope | null => {
        if (batchAfter.has(docPath)) return batchAfter.get(docPath)!;
        const stored = this.getRecordSync(docPath);
        batchBefore.set(docPath, stored);
        return stored;
      };

      const stagedOps: Array<{
        op: PreparedBatchOp;
        before: RecordEnvelope | null;
        after: RecordEnvelope | null;
      }> = [];

      for (const item of preparedOps) {
        const current = getCurrent(item.path);
        if (item.op === "create") {
          if (current) {
            throw new FlamingoError("VERSION_CONFLICT", `Document '${item.path}' already exists.`);
          }
          const created: RecordEnvelope = {
            id: item.id,
            path: item.path,
            collection: item.col.collectionPath,
            version: 1,
            createdAt: nowIso,
            updatedAt: nowIso,
            ownerId: hydrated.uid,
            sessionId: hydrated.session?.id ?? null,
            createdBy: item.createdBy,
            updatedBy: item.updatedBy,
            data: item.prepared.data,
          };
          batchAfter.set(item.path, created);
          stagedOps.push({ op: item, before: null, after: created });
        } else if (item.op === "update") {
          if (!current) {
            throw new FlamingoError("NOT_FOUND", `Document '${item.path}' not found.`);
          }
          if (item.ifVersion !== undefined && current.version !== item.ifVersion) {
            throw new FlamingoError(
              "VERSION_CONFLICT",
              `Version mismatch on '${item.path}': expected ${item.ifVersion}, found ${current.version}.`,
              { details: { expectedVersion: item.ifVersion, actualVersion: current.version } },
            );
          }
          if (
            (current.version !== item.existingBefore.version ||
              current.createdAt !== item.existingBefore.createdAt) &&
            (item.prepared.secretFieldPaths.length > 0 || collectSecretRefs(current.data).size > 0)
          ) {
            throw new FlamingoError(
              "VERSION_CONFLICT",
              `'${item.path}' changed while this update was being prepared; retry it.`,
              { details: { expectedVersion: item.existingBefore.version, actualVersion: current.version } },
            );
          }
          const updated: RecordEnvelope = {
            ...current,
            version: current.version + 1,
            updatedAt: nowIso,
            updatedBy: item.updatedBy,
            data: item.prepared.data,
          };
          batchAfter.set(item.path, updated);
          stagedOps.push({ op: item, before: current, after: updated });
        } else {
          if (!current) {
            throw new FlamingoError("NOT_FOUND", `Document '${item.path}' not found.`);
          }
          if (item.ifVersion !== undefined && current.version !== item.ifVersion) {
            throw new FlamingoError("VERSION_CONFLICT", `Version mismatch on '${item.path}'.`, {
              details: { expectedVersion: item.ifVersion, actualVersion: current.version },
            });
          }
          if (item.parsedDoc.collectionPath === RESERVED_APIS_COLLECTION) {
            this.assertDeveloper(hydrated, `remove outside APIs (${RESERVED_APIS_COLLECTION})`);
          }
          batchAfter.set(item.path, null);
          stagedOps.push({ op: item, before: current, after: null });
        }
      }

      // Authorize every operation with full visibility of both pre-batch (`get`/`exists`) and
      // final post-batch (`getAfter`/`existsAfter`) document states.
      for (const staged of stagedOps) {
        const rules = this.rulesForPath(staged.op.path);
        if (staged.op.op === "create") {
          rules.assertAllowed({
            method: "create",
            path: staged.op.path,
            auth: hydrated,
            resource: null,
            requestData: staged.after!.data,
            time: nowDate,
            batchBefore,
            batchAfter,
          });
        } else if (staged.op.op === "update") {
          rules.assertAllowed({
            method: "update",
            path: staged.op.path,
            auth: hydrated,
            resource: staged.before,
            requestData: staged.after!.data,
            time: nowDate,
            batchBefore,
            batchAfter,
          });
        } else {
          rules.assertAllowed({
            method: "delete",
            path: staged.op.path,
            auth: hydrated,
            resource: staged.before,
            time: nowDate,
            batchBefore,
            batchAfter,
          });
        }
      }

      // Commit all operations atomically inside this transaction.
      const rawResults: Array<RecordEnvelope | { deleted: true; path: string; commitSeq: number }> = [];
      const changes: LiveQueryChange[] = [];
      let commitSeq = 0;

      const deleteOneInBatchSync = (
        docPath: string,
        alreadyAuthorized: boolean,
        clientMutationId?: string,
      ): number => {
        const existing = this.getRecordSync(docPath);
        if (!existing) {
          throw new FlamingoError("NOT_FOUND", `Document '${docPath}' not found.`);
        }
        const parsedTarget = parseDocumentPath(docPath);
        if (!alreadyAuthorized) {
          this.rulesForPath(docPath).assertAllowed({
            method: "delete",
            path: docPath,
            auth: hydrated,
            resource: existing,
            time: nowDate,
            batchBefore,
            batchAfter,
          });
          if (parsedTarget.collectionPath === RESERVED_APIS_COLLECTION) {
            this.assertDeveloper(hydrated, `remove outside APIs (${RESERVED_APIS_COLLECTION})`);
          }
        }

        const incoming = this.ctx.storage.sql
          .exec<{ from_path: string; on_delete: string }>(
            "SELECT from_path, on_delete FROM _refs WHERE to_path = ?",
            docPath,
          )
          .toArray();
        const restricted = incoming.filter((r) => r.on_delete === "restrict");
        if (restricted.length > 0) {
          throw new FlamingoError(
            "REF_RESTRICTED",
            `Cannot delete '${docPath}' because ${restricted.length} record(s) reference it with $onDelete='restrict'.`,
            { details: { referencingPaths: restricted.map((r) => r.from_path) } },
          );
        }

        this.ctx.storage.sql.exec("DELETE FROM _records WHERE path = ?", docPath);
        this.ctx.storage.sql.exec("DELETE FROM _index_entries WHERE record_path = ?", docPath);
        if (this.ftsAvailable) {
          this.ctx.storage.sql.exec("DELETE FROM _fts_entries WHERE record_path = ?", docPath);
        }
        this.ctx.storage.sql.exec("DELETE FROM _vector_entries WHERE record_path = ?", docPath);
        this.ctx.storage.sql.exec("DELETE FROM _refs WHERE from_path = ? OR to_path = ?", docPath, docPath);
        this.secretStore.deleteRecordSync(docPath);
        if (parsedTarget.collectionPath === RESERVED_APIS_COLLECTION) {
          this.pageApis.deleteApiSync(parsedTarget.id);
        }
        this.adjustAssetRefCountsSync(hydrated, [], extractAssetIds(existing.data));
        this.chargeUsageSync(hydrated, "op.delete", 1);

        const delSeq = this.recordChangeLogSync(
          parsedTarget.collectionPath,
          parsedTarget.collectionName,
          existing,
          null,
        );
        this.recordReservedDeleteAuditSync(hydrated, parsedTarget.collectionPath, parsedTarget.id, existing.data);
        changes.push({
          collectionPath: parsedTarget.collectionPath,
          collectionName: parsedTarget.collectionName,
          seq: delSeq,
          before: existing,
          after: null,
          ...(clientMutationId ? { clientMutationId } : {}),
        });
        let maxSeq = delSeq;

        for (const inc of incoming) {
          if (isReservedPath(inc.from_path)) continue;
          if (inc.on_delete === "cascade" && this.getRecordSync(inc.from_path)) {
            maxSeq = Math.max(maxSeq, deleteOneInBatchSync(inc.from_path, false));
          } else if (inc.on_delete === "nullify") {
            const refDoc = this.getRecordSync(inc.from_path);
            if (refDoc) {
              const cleaned = nullifyRefsToTarget(refDoc.data, docPath);
              this.ctx.storage.sql.exec(
                "UPDATE _records SET version = version + 1, data_json = ?, updated_at = ? WHERE path = ?",
                JSON.stringify(cleaned),
                nowIso,
                inc.from_path,
              );
              const refParsed = parseDocumentPath(inc.from_path);
              this.writeRecordIndexesAndRefsSync(
                refParsed.collectionPath,
                refParsed.collectionName,
                refParsed.id,
                inc.from_path,
                cleaned,
              );
              const updatedRef: RecordEnvelope = {
                ...refDoc,
                version: refDoc.version + 1,
                updatedAt: nowIso,
                data: cleaned,
              };
              const refSeq = this.recordChangeLogSync(
                refParsed.collectionPath,
                refParsed.collectionName,
                refDoc,
                updatedRef,
              );
              changes.push({
                collectionPath: refParsed.collectionPath,
                collectionName: refParsed.collectionName,
                seq: refSeq,
                before: refDoc,
                after: updatedRef,
              });
              maxSeq = Math.max(maxSeq, refSeq);
            }
          }
        }
        return maxSeq;
      };

      for (const staged of stagedOps) {
        if (staged.op.op === "create") {
          const item = staged.op;
          const created = staged.after!;
          this.ctx.storage.sql.exec(
            `INSERT INTO _records
             (collection_path, collection_name, id, path, version, data_json, owner_id, session_id, created_by_json, updated_by_json, created_at, updated_at)
             VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`,
            item.col.collectionPath,
            item.col.collectionName,
            item.id,
            item.path,
            item.dataJson,
            hydrated.uid,
            hydrated.session?.id ?? null,
            JSON.stringify(item.createdBy),
            JSON.stringify(item.updatedBy),
            nowIso,
            nowIso,
          );
          this.commitDocumentWriteSync(item.path, item.col.collectionPath, item.prepared, nowIso);
          this.writeRecordIndexesAndRefsSync(
            item.col.collectionPath,
            item.col.collectionName,
            item.id,
            item.path,
            created.data,
          );
          this.adjustAssetRefCountsSync(hydrated, item.assetIds, []);
          this.chargeUsageSync(hydrated, "op.write", 1);
          this.touchAgentFromAuthSync(hydrated, nowIso);
          const nextSeq = this.recordChangeLogSync(item.col.collectionPath, item.col.collectionName, null, created);
          this.recordReservedWriteAuditSync(hydrated, item.col.collectionPath, item.id, created.data, "create", nowIso);
          commitSeq = Math.max(commitSeq, nextSeq);
          changes.push({
            collectionPath: item.col.collectionPath,
            collectionName: item.col.collectionName,
            seq: nextSeq,
            before: null,
            after: created,
            ...(item.clientMutationId ? { clientMutationId: item.clientMutationId } : {}),
          });
          rawResults.push({ ...created, commitSeq: nextSeq });
        } else if (staged.op.op === "update") {
          const item = staged.op;
          const current = staged.before!;
          const updated = staged.after!;
          this.ctx.storage.sql.exec(
            `UPDATE _records SET version = ?, data_json = ?, updated_by_json = ?, updated_at = ?
             WHERE path = ?`,
            updated.version,
            item.dataJson,
            JSON.stringify(item.updatedBy),
            nowIso,
            item.path,
          );
          this.commitDocumentWriteSync(item.path, item.parsedDoc.collectionPath, item.prepared, nowIso);
          this.writeRecordIndexesAndRefsSync(
            item.parsedDoc.collectionPath,
            item.parsedDoc.collectionName,
            item.parsedDoc.id,
            item.path,
            updated.data,
          );
          const oldAssets = new Set(extractAssetIds(current.data));
          const newAssets = new Set(extractAssetIds(updated.data));
          const added = [...newAssets].filter((a) => !oldAssets.has(a));
          const removed = [...oldAssets].filter((a) => !newAssets.has(a));
          this.adjustAssetRefCountsSync(hydrated, added, removed);
          this.chargeUsageSync(hydrated, "op.write", 1);
          this.touchAgentFromAuthSync(hydrated, nowIso);
          const nextSeq = this.recordChangeLogSync(
            item.parsedDoc.collectionPath,
            item.parsedDoc.collectionName,
            current,
            updated,
          );
          this.recordReservedWriteAuditSync(
            hydrated,
            item.parsedDoc.collectionPath,
            item.parsedDoc.id,
            updated.data,
            "update",
            nowIso,
          );
          commitSeq = Math.max(commitSeq, nextSeq);
          changes.push({
            collectionPath: item.parsedDoc.collectionPath,
            collectionName: item.parsedDoc.collectionName,
            seq: nextSeq,
            before: current,
            after: updated,
            ...(item.clientMutationId ? { clientMutationId: item.clientMutationId } : {}),
          });
          rawResults.push({ ...updated, commitSeq: nextSeq });
        } else {
          const item = staged.op;
          const delSeq = deleteOneInBatchSync(item.path, true, item.clientMutationId);
          commitSeq = Math.max(commitSeq, delSeq);
          rawResults.push({ deleted: true, path: item.path, commitSeq: delSeq });
        }
      }

      const out = commitSeq > 0 ? { results: rawResults, commitSeq } : { results: rawResults };
      if (opts?.idempotencyKey && reqHash) {
        this.saveIdempotencySync(hydrated, opts.idempotencyKey, reqHash, out);
      }
      return { replayed: false as const, out, changes };
    });

    if (txOut.replayed) {
      return txOut.out;
    }

    if (txOut.changes.length > 0) {
      await this.dispatchLiveQueryChanges(txOut.changes);
    }
    if (touchedPages) {
      await this.syncSiteSummaryToOrg(meta);
    }

    const expandedResults = await Promise.all(
      txOut.out.results.map(async (item) => {
        if (item && typeof item === "object" && "data" in item && "path" in item) {
          const rec = item as RecordEnvelope;
          const expanded = await this.expandRecordAssets(rec, hydrated);
          return rec.commitSeq ? { ...expanded, commitSeq: rec.commitSeq } : expanded;
        }
        return item;
      }),
    );
    return txOut.out.commitSeq
      ? { results: expandedResults, commitSeq: txOut.out.commitSeq }
      : { results: expandedResults };
  }

  /* ----------------------------- Outside APIs (`flamingo:apis`) ----------------------------- */

  private assertInvokeAllowedSync(hydrated: AuthContext, installed: InstalledApi): void {
    this.rules().assertAllowed({ method: "invoke", path: installed.path, auth: hydrated, resource: installed.record });
  }

  /** Whose OAuth connection `hydrated` uses for an API, enforcing who may manage the shared one. */
  private connectionPrincipalSync(hydrated: AuthContext, installed: InstalledApi, manage: boolean): string {
    const principal = this.pageApis.principalFor(installed, hydrated);
    if (principal === null) {
      throw new FlamingoError("UNAUTHENTICATED", `Sign in to connect outside API '${installed.id}'.`);
    }
    if (manage && principal === INSTALLER_PRINCIPAL && !isDatabaseDeveloper(hydrated)) {
      throw new FlamingoError(
        "FORBIDDEN_SCOPE",
        `Only a database owner/developer can connect or disconnect the shared account of outside API '${installed.id}'.`,
      );
    }
    return principal;
  }

  /** APIs this caller may invoke, with whether each OAuth API is connected for them. */
  async listPageApis(auth: AuthContext): Promise<Array<Omit<PageApiStatus, "connectUrl">>> {
    this.assertOrg(auth);
    const hydrated = this.hydrateAuth(auth);
    const rules = this.rules();
    return this.pageApis
      .listSync()
      .filter((a) => rules.authorize({ method: "invoke", path: a.path, auth: hydrated, resource: a.record }).allowed)
      .map((a) => this.pageApis.status(a, hydrated));
  }

  /** Authorize a request to an installed API and say how to send it (credentials included). */
  async planApiCall(
    auth: AuthContext,
    input: { host: string; path: string; method: string },
  ): Promise<ApiCallPlan> {
    const meta = this.assertOrg(auth);
    const hydrated = this.hydrateAuth(auth);
    await this.ensureQuota(meta, 1);
    for (let attempt = 0; ; attempt++) {
      // Authorize against the installation as it is now (again after a lost refresh race).
      const installed = this.authorizeApiCallSync(hydrated, input);
      if (attempt === 0) this.chargeUsageSync(hydrated, "api.call", 1);
      const step = await this.pageApis.planCall(installed, hydrated);
      if (step.kind === "send") return { apiId: step.apiId, headers: step.headers, query: step.query };
      const refreshed = await this.refreshApiConnection(step);
      if (refreshed) return refreshed;
      if (attempt >= 1) {
        throw new FlamingoError("API_NOT_CONNECTED", `Outside API '${step.apiId}' keeps changing; retry.`, {
          retryable: true,
          details: { apiId: step.apiId },
        });
      }
    }
  }

  /** The installed API serving `input.host`, if the caller may send this request to it. */
  private authorizeApiCallSync(
    hydrated: AuthContext,
    input: { host: string; path: string; method: string },
  ): InstalledApi {
    const installed = this.pageApis.findByHostSync(input.host);
    if (!installed) {
      throw new FlamingoError("NOT_FOUND", `No outside API is installed for host '${input.host}'.`, {
        details: { host: input.host },
        hint: `A database owner can install one in ${RESERVED_APIS_COLLECTION} (MCP: apis_install).`,
      });
    }
    if (!(installed.api.methods as readonly string[]).includes(input.method)) {
      throw new FlamingoError(
        "FORBIDDEN_SCOPE",
        `Outside API '${installed.id}' does not allow ${input.method} requests (allowed: ${installed.api.methods.join(", ")}).`,
      );
    }
    if (!installed.api.paths.some((prefix) => input.path.startsWith(prefix))) {
      throw new FlamingoError(
        "FORBIDDEN_SCOPE",
        `Outside API '${installed.id}' does not allow path '${input.path}' (allowed prefixes: ${installed.api.paths.join(", ")}).`,
      );
    }
    this.assertInvokeAllowedSync(hydrated, installed);
    return installed;
  }

  /**
   * Refresh an OAuth connection, once at a time per connection: concurrent calls share the
   * refresh (providers may accept each refresh token only once). The result is stored and used
   * only if the connection is still the one refreshed; otherwise `null` (a disconnect throws):
   * the caller re-plans against the current installation, never reusing this plan's destination.
   */
  private refreshApiConnection(step: Extract<ApiCallStep, { kind: "refresh" }>): Promise<ApiCallPlan | null> {
    const key = `${step.apiId}\u0000${step.principal}\u0000${step.revision}`;
    let pending = this.apiRefreshes.get(key);
    if (!pending) {
      pending = (async () => {
        const tokens = await refreshTokens(step.client, step.refreshToken);
        const sealed = await this.pageApis.sealConnection(step.apiId, step.principal, tokens);
        const row = this.pageApis.connectionRowSync(step.apiId, step.principal);
        if (row?.ct === step.revision) {
          this.pageApis.writeConnectionSync(step.apiId, step.principal, sealed);
          return bearerPlan(step.apiId, tokens.accessToken);
        }
        if (!row) throw notConnected(step.apiId);
        return null;
      })().finally(() => this.apiRefreshes.delete(key));
      this.apiRefreshes.set(key, pending);
    }
    return pending;
  }

  /** Start connecting an OAuth API: where to send the viewer, and whose connection it becomes. */
  async apiOAuthStart(auth: AuthContext, apiId: string): Promise<ApiOAuthStart> {
    this.assertOrg(auth);
    const hydrated = this.hydrateAuth(auth);
    const installed = this.pageApis.getSync(apiId);
    this.assertInvokeAllowedSync(hydrated, installed);
    return this.pageApis.oauthStart(installed, this.connectionPrincipalSync(hydrated, installed, true));
  }

  /** The OAuth client (with its secret) for exchanging a code for `principal`'s connection. */
  async apiOAuthClient(auth: AuthContext, apiId: string, principal: string): Promise<ApiOAuthClient> {
    this.assertOrg(auth);
    const hydrated = this.hydrateAuth(auth);
    const installed = this.pageApis.getSync(apiId);
    this.assertInvokeAllowedSync(hydrated, installed);
    if (this.connectionPrincipalSync(hydrated, installed, true) !== principal) {
      throw new FlamingoError("FORBIDDEN_SCOPE", `This sign-in was started for a different account of outside API '${apiId}'.`);
    }
    return this.pageApis.oauthClient(installed, principal);
  }

  /**
   * Store a connection after the OAuth callback. `binding` is the API's binding the sign-in was
   * authorized for: tokens are encrypted first, then (synchronously, so no edit can interleave)
   * checked against the current installation and written.
   */
  async storeApiConnection(
    auth: AuthContext,
    apiId: string,
    principal: string,
    tokens: ApiTokens,
    binding: string,
  ): Promise<void> {
    this.assertOrg(auth);
    const sealed = await this.pageApis.sealConnection(apiId, principal, tokens);
    const hydrated = this.hydrateAuth(auth);
    const installed = this.pageApis.getSync(apiId);
    this.assertInvokeAllowedSync(hydrated, installed);
    if (this.connectionPrincipalSync(hydrated, installed, true) !== principal) {
      throw new FlamingoError("FORBIDDEN_SCOPE", `Cannot store a connection of outside API '${apiId}' for another account.`);
    }
    if (binding !== apiBinding(installed.api)) {
      throw new FlamingoError("UNAUTHENTICATED", `Outside API '${apiId}' changed while you were signing in. Connect it again.`);
    }
    this.pageApis.writeConnectionSync(apiId, principal, sealed);
  }


  async disconnectApi(auth: AuthContext, apiId: string): Promise<{ disconnected: true; apiId: string }> {
    this.assertOrg(auth);
    const hydrated = this.hydrateAuth(auth);
    const installed = this.pageApis.getSync(apiId);
    this.pageApis.deleteConnectionSync(apiId, this.connectionPrincipalSync(hydrated, installed, true));
    return { disconnected: true, apiId };
  }

  /* ----------------------------- Human-entered secrets ----------------------------- */

  /**
   * Ask a person to type a `$secret` value into a document field through a one-time page, so the
   * value never passes through an agent. Developer-only; the document must exist.
   */
  async createSecretRequest(
    auth: AuthContext,
    input: { path: string; field: string; label?: string },
  ): Promise<SecretRequestInfo> {
    this.assertOrg(auth);
    const hydrated = this.assertDeveloper(auth, "request secrets");
    const docPath = parseDocumentPath(input.path).documentPath;
    const record = this.getRecordSync(docPath);
    if (!record) {
      throw new FlamingoError("NOT_FOUND", `Document '${docPath}' not found; create it before requesting a secret for it.`);
    }
    if (!/^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+|\[\d+\])*$/.test(input.field)) {
      throw new FlamingoError("INVALID_QUERY", `Invalid field path '${input.field}' (use e.g. auth.clientSecret).`);
    }
    getAtFieldPath({}, input.field); // rejects segments such as __proto__
    const id = createId("secretRequest");
    const now = Date.now();
    const expiresAt = now + SECRET_REQUEST_TTL_MS;
    this.ctx.storage.sql.exec(
      `INSERT INTO _secret_requests (id, record_path, field_path, label, requested_by, created_at, expires_at, fulfilled_at, binding)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
      id,
      docPath,
      input.field,
      input.label ?? null,
      hydrated.uid,
      now,
      expiresAt,
      this.secretRequestBindingSync(record),
    );
    return { id, path: docPath, field: input.field, label: input.label ?? null, expiresAt, fulfilledAt: null };
  }

  async getSecretRequest(auth: AuthContext, id: string): Promise<SecretRequestInfo> {
    this.assertOrg(auth);
    this.assertDeveloper(auth, "view secret requests");
    return this.secretRequestSync(id);
  }

  async fulfillSecretRequest(auth: AuthContext, id: string, value: string): Promise<SecretRequestInfo> {
    this.assertOrg(auth);
    this.assertDeveloper(auth, "set secrets");
    const request = this.secretRequestSync(id);
    if (request.fulfilledAt !== null) {
      throw new FlamingoError("INVALID_QUERY", "This secret request has already been used.");
    }
    if (request.expiresAt <= Date.now()) {
      throw new FlamingoError("INVALID_QUERY", "This secret request has expired; ask the agent for a new link.");
    }
    const record = this.getRecordSync(request.path);
    if (!record) throw new FlamingoError("NOT_FOUND", `Document '${request.path}' no longer exists.`);
    const binding = this.secretRequestBindingRowSync(id);
    const next = structuredClone(record.data);
    setAtFieldPath(next, request.field, { $secret: value });
    const fulfilledAt = Date.now();
    await this.updateRecord(auth, request.path, next, {
      ifVersion: record.version,
      // Consume the link in the same transaction that stores the secret, and only for the
      // document (and, for an outside API, the destinations) the link was issued for.
      _inTransaction: (current) => {
        if (this.secretRequestBindingSync(current) !== binding) {
          throw new FlamingoError(
            "INVALID_QUERY",
            `'${request.path}' changed since this link was issued (replaced, or new hosts / OAuth client); ask the agent for a new link.`,
          );
        }
        const claimed = this.ctx.storage.sql.exec(
          "UPDATE _secret_requests SET fulfilled_at = ? WHERE id = ? AND fulfilled_at IS NULL AND expires_at > ?",
          fulfilledAt,
          id,
          fulfilledAt,
        ).rowsWritten;
        if (claimed !== 1) throw new FlamingoError("INVALID_QUERY", "This secret request has already been used.");
      },
    });
    return { ...request, fulfilledAt };
  }

  /** What a secret request is bound to: the document's identity, plus an outside API's destinations. */
  private secretRequestBindingSync(record: RecordEnvelope): string {
    const api = record.collection === RESERVED_APIS_COLLECTION ? apiBinding(parsePageApi(record.data)) : "";
    return `${record.createdAt}\u0000${api}`;
  }

  private secretRequestBindingRowSync(id: string): string | null {
    return (
      this.ctx.storage.sql.exec<{ binding: string | null }>("SELECT binding FROM _secret_requests WHERE id = ?", id).toArray()[0]
        ?.binding ?? null
    );
  }

  private secretRequestSync(id: string): SecretRequestInfo {
    const row = this.ctx.storage.sql
      .exec<{
        id: string;
        record_path: string;
        field_path: string;
        label: string | null;
        expires_at: number;
        fulfilled_at: number | null;
      }>("SELECT id, record_path, field_path, label, expires_at, fulfilled_at FROM _secret_requests WHERE id = ?", id)
      .toArray()[0];
    if (!row) throw new FlamingoError("NOT_FOUND", `Secret request '${id}' not found.`);
    return {
      id: row.id,
      path: row.record_path,
      field: row.field_path,
      label: row.label,
      expiresAt: Number(row.expires_at),
      fulfilledAt: row.fulfilled_at === null ? null : Number(row.fulfilled_at),
    };
  }

  /* ----------------------------- `flamingo:pages` Static Site Resolution ----------------------------- */

  private computeSiteSummarySync(): DatabaseSiteSummary {
    const rows = this.ctx.storage.sql
      .exec<{ id: string; version: number; data_json: string; updated_at: string }>(
        "SELECT id, version, data_json, updated_at FROM _records WHERE collection_path = ? ORDER BY id ASC",
        RESERVED_PAGES_COLLECTION,
      )
      .toArray();

    if (rows.length === 0) {
      return { hasSite: false, siteRoute: null, siteUpdatedAt: null, siteRevision: null };
    }

    let hasRootHtml = false;
    const otherHtmlRoutes: string[] = [];
    let maxUpdatedAt: string | null = null;
    const fingerprintParts: string[] = [];

    for (const row of rows) {
      if (!maxUpdatedAt || row.updated_at > maxUpdatedAt) {
        maxUpdatedAt = row.updated_at;
      }
      fingerprintParts.push(`${row.id}@${row.version}:${row.updated_at}`);

      let data: Record<string, unknown>;
      try {
        data = JSON.parse(row.data_json) as Record<string, unknown>;
      } catch {
        continue;
      }

      const assetObj = data.asset as { $asset?: string } | undefined;
      let assetMimeType: string | null = null;
      if (assetObj && typeof assetObj.$asset === "string") {
        const assetRow = this.ctx.storage.sql
          .exec<{ mime_type: string }>("SELECT mime_type FROM _assets WHERE id = ?", assetObj.$asset)
          .toArray()[0];
        if (!assetRow) continue;
        assetMimeType = assetRow.mime_type;
      }

      const contentType =
        typeof data.contentType === "string"
          ? data.contentType
          : (assetMimeType ?? "text/html; charset=utf-8");
      if (!contentType.toLowerCase().includes("text/html")) continue;

      const rawRoute = typeof data.route === "string" ? data.route.trim() : "";
      if (rawRoute === "/" || rawRoute === "/index.html" || data.spaFallback === true) {
        hasRootHtml = true;
      } else if (rawRoute.startsWith("/")) {
        otherHtmlRoutes.push(rawRoute);
      }
    }

    if (!hasRootHtml && otherHtmlRoutes.length === 0) {
      return { hasSite: false, siteRoute: null, siteUpdatedAt: null, siteRevision: null };
    }

    otherHtmlRoutes.sort();
    const siteRoute = hasRootHtml ? "/" : otherHtmlRoutes[0]!;
    const siteRevision = fnv1aHex(fingerprintParts.join("|"));
    return {
      hasSite: true,
      siteRoute,
      siteUpdatedAt: maxUpdatedAt,
      siteRevision,
    };
  }

  async getSiteSummary(): Promise<DatabaseSiteSummary> {
    if (!this.getMetaValue("database_id")) {
      return { hasSite: false, siteRoute: null, siteUpdatedAt: null, siteRevision: null };
    }
    return this.computeSiteSummarySync();
  }

  private async syncSiteSummaryToOrg(meta: DbMeta): Promise<void> {
    const summary = this.computeSiteSummarySync();
    try {
      await this.env.ORG_DO.getByName(doNames.org(meta.orgId)).setDatabaseSiteInfo({
        databaseId: meta.databaseId,
        hasSite: summary.hasSite,
        siteRoute: summary.siteRoute,
        siteUpdatedAt: summary.siteUpdatedAt,
        siteRevision: summary.siteRevision,
      });
    } catch (err) {
      if (toFlamingoError(err).code !== "NOT_FOUND") {
        throw err;
      }
    }
  }

  async resolveSitePage(
    auth: AuthContext,
    rawRoute: string,
  ): Promise<ResolvedSitePage | null> {
    const meta = this.assertOrg(auth);
    const hydrated = this.hydrateAuth(auth);
    await this.ensureQuota(meta, 1);

    const cleanRoute = "/" + rawRoute.replace(/^\/+|\/+$/g, "");
    const candidates =
      cleanRoute === "/"
        ? ["/", "/index.html"]
        : [cleanRoute, `${cleanRoute}/index.html`];

    const rows = this.ctx.storage.sql
      .exec<{
        id: string;
        path: string;
        collection_path: string;
        version: number;
        data_json: string;
        owner_id: string | null;
        session_id: string | null;
        created_at: string;
        updated_at: string;
      }>("SELECT * FROM _records WHERE collection_path = ?", RESERVED_PAGES_COLLECTION)
      .toArray();

    let matchedRec: RecordEnvelope | null = null;
    for (const targetRoute of candidates) {
      const found = rows.find((r) => {
        const d = JSON.parse(r.data_json) as Record<string, unknown>;
        return d.route === targetRoute;
      });
      if (found) {
        matchedRec = this.rowToRecord(found);
        break;
      }
    }

    // SPA fallback if any page sets `spaFallback: true`
    if (!matchedRec) {
      const fallback = rows.find((r) => {
        const d = JSON.parse(r.data_json) as Record<string, unknown>;
        return d.spaFallback === true;
      });
      if (fallback) matchedRec = this.rowToRecord(fallback);
    }

    this.chargeUsageSync(hydrated, "op.read", 1);
    if (!matchedRec) return null;

    const rules = this.rules();
    rules.assertAllowed({ method: "get", path: matchedRec.path, auth: hydrated, resource: matchedRec });

    const data = matchedRec.data;
    const route = typeof data.route === "string" ? data.route : cleanRoute;
    const cacheControl = sanitizePrivateCacheControl(data.cacheControl);
    const etag = `"v${matchedRec.version}-${matchedRec.id}"`;

    const hideChrome = data.hideChrome === true;
    const themeMode: PageThemeMode | undefined =
      data.theme === "none" || data.theme === "flamingo" ? data.theme : undefined;

    // Serve R2-backed $asset if present
    const assetObj = data.asset as { $asset?: string } | undefined;
    if (assetObj && typeof assetObj.$asset === "string") {
      const assetRow = this.ctx.storage.sql
        .exec<{ object_key: string; mime_type: string }>(
          "SELECT object_key, mime_type FROM _assets WHERE id = ?",
          assetObj.$asset,
        )
        .toArray()[0];
      if (!assetRow) return null;
      return {
        pageId: matchedRec.id,
        route,
        databaseName: meta.name,
        contentType:
          typeof data.contentType === "string" ? data.contentType : assetRow.mime_type,
        cacheControl,
        etag,
        ...(hideChrome ? { hideChrome: true } : {}),
        ...(themeMode ? { themeMode } : {}),
        r2ObjectKey: assetRow.object_key,
      };
    }

    return {
      pageId: matchedRec.id,
      route,
      databaseName: meta.name,
      contentType:
        typeof data.contentType === "string"
          ? data.contentType
          : inferContentType(route),
      cacheControl,
      etag,
      ...(hideChrome ? { hideChrome: true } : {}),
      ...(themeMode ? { themeMode } : {}),
      body: typeof data.body === "string" ? data.body : "",
    };
  }

  /* ----------------------------- PITR Checkpoints & Rollback ----------------------------- */

  async createCheckpoint(auth: AuthContext, label?: string): Promise<CheckpointRecord> {
    this.assertOrg(auth);
    const hydrated = this.hydrateAuth(auth);
    if (!isDatabaseDeveloper(hydrated)) {
      throw new FlamingoError(
        "FORBIDDEN_SCOPE",
        "Only a database owner/developer can create PITR checkpoints.",
      );
    }
    let bookmark: string;
    try {
      bookmark = await this.ctx.storage.getCurrentBookmark();
    } catch {
      bookmark = `local_${Date.now()}`;
    }
    const checkpointId = createId("checkpoint");
    const createdAt = new Date().toISOString();
    const snapshot = {
      records: this.ctx.storage.sql.exec("SELECT * FROM _records").toArray(),
      indexEntries: this.ctx.storage.sql.exec("SELECT * FROM _index_entries").toArray(),
      refs: this.ctx.storage.sql.exec("SELECT * FROM _refs").toArray(),
      rules: this.ctx.storage.sql.exec("SELECT * FROM _rules").toArray(),
      dbRoles: this.ctx.storage.sql.exec("SELECT * FROM _db_roles").toArray(),
      secrets: this.ctx.storage.sql.exec("SELECT * FROM _secrets").toArray(),
      apiConnections: this.ctx.storage.sql.exec("SELECT * FROM _api_connections").toArray(),
    };
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        "INSERT INTO _checkpoints (checkpoint_id, bookmark, label, snapshot_json, created_at) VALUES (?, ?, ?, ?, ?)",
        checkpointId,
        bookmark,
        label ?? null,
        JSON.stringify(snapshot),
        createdAt,
      );
      this.recordAuditSync({
        action: "checkpoint.create",
        resourceType: "checkpoint",
        resourceId: checkpointId,
        resourceName: label ?? checkpointId,
        actor: this.actorFromAuth(hydrated),
        details: { bookmark, ...(label ? { label } : {}) },
        nowIso: createdAt,
      });
    });
    return { checkpointId, bookmark, label, createdAt };
  }

  async rollbackToCheckpoint(
    auth: AuthContext,
    checkpointId: string,
  ): Promise<{
    restored: true;
    checkpointId: string;
    bookmark: string;
    label?: string | null;
    needsRestart?: boolean;
  }> {
    const meta = this.assertOrg(auth);
    const hydrated = this.hydrateAuth(auth);
    if (!isDatabaseDeveloper(hydrated)) {
      throw new FlamingoError(
        "FORBIDDEN_SCOPE",
        "Only a database owner/developer can rollback a database.",
      );
    }
    const row = this.ctx.storage.sql
      .exec<{ bookmark: string; label: string | null; snapshot_json: string | null }>(
        "SELECT bookmark, label, snapshot_json FROM _checkpoints WHERE checkpoint_id = ?",
        checkpointId,
      )
      .toArray()[0];
    if (!row) {
      throw new FlamingoError("NOT_FOUND", `Checkpoint '${checkpointId}' not found.`);
    }
    try {
      await this.ctx.storage.onNextSessionRestoreBookmark(row.bookmark);
      this.pendingRollbackRestart = true;
      for (const ws of this.ctx.getWebSockets()) {
        try {
          ws.close(1012, "Database rolling back to checkpoint");
        } catch {
          // ignore already-closed sockets
        }
      }
      // Clear cached site metadata so OrgDO lazily refreshes it after the restored session starts.
      await this.env.ORG_DO.getByName(doNames.org(meta.orgId))
        .resetDatabaseSiteInfo(meta.databaseId)
        .catch(() => {});
      // Safety net: if a direct stub caller doesn't call `abortForRestore()`, still force the restart
      // shortly after returning so the queued PITR restore never lingers pending until a later eviction.
      this.ctx.waitUntil(
        new Promise<void>((resolve) => setTimeout(resolve, 250)).then(() => {
          if (this.pendingRollbackRestart) {
            this.ctx.abort("checkpoint.rollback");
          }
        }),
      );
      return {
        restored: true,
        checkpointId,
        bookmark: row.bookmark,
        label: row.label,
        needsRestart: true,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes("point-in-time recovery") || !row.snapshot_json) {
        throw err;
      }
      // Local dev / Miniflare fallback when SQLite native PITR bookmarks are unavailable:
      // atomically restore records, indexes, refs, rules, and DB roles from the checkpoint snapshot.
      const snap = JSON.parse(row.snapshot_json) as {
        records: Array<Record<string, unknown>>;
        indexEntries: Array<Record<string, unknown>>;
        refs: Array<Record<string, unknown>>;
        rules: Array<Record<string, unknown>>;
        dbRoles: Array<Record<string, unknown>>;
        /** Absent in checkpoints taken before `$secret` fields existed. */
        secrets?: Array<Record<string, unknown>>;
        apiConnections?: Array<Record<string, unknown>>;
      };
      this.ctx.storage.transactionSync(() => {
        this.ctx.storage.sql.exec("DELETE FROM _records");
        this.ctx.storage.sql.exec("DELETE FROM _index_entries");
        this.ctx.storage.sql.exec("DELETE FROM _refs");
        this.ctx.storage.sql.exec("DELETE FROM _rules");
        this.ctx.storage.sql.exec("DELETE FROM _db_roles");

        for (const r of snap.records) {
          this.ctx.storage.sql.exec(
            `INSERT INTO _records
             (collection_path, collection_name, id, path, version, data_json, owner_id, session_id, created_by_json, updated_by_json, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            r.collection_path,
            r.collection_name,
            r.id,
            r.path,
            r.version,
            r.data_json,
            r.owner_id ?? null,
            r.session_id ?? null,
            r.created_by_json ?? null,
            r.updated_by_json ?? null,
            r.created_at,
            r.updated_at,
          );
        }
        for (const e of snap.indexEntries) {
          this.ctx.storage.sql.exec(
            `INSERT INTO _index_entries
             (collection_path, collection_name, field, val_type, val_num, val_text, record_id, record_path)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            e.collection_path,
            e.collection_name,
            e.field,
            e.val_type,
            e.val_num ?? null,
            e.val_text ?? null,
            e.record_id,
            e.record_path,
          );
        }
        for (const ref of snap.refs) {
          this.ctx.storage.sql.exec(
            `INSERT INTO _refs (from_path, field_path, to_path, on_delete) VALUES (?, ?, ?, ?)`,
            ref.from_path,
            ref.field_path,
            ref.to_path,
            ref.on_delete,
          );
        }
        for (const ru of snap.rules) {
          this.ctx.storage.sql.exec(
            `INSERT INTO _rules (id, bundle_json, version, updated_at) VALUES (?, ?, ?, ?)`,
            ru.id,
            ru.bundle_json,
            ru.version,
            ru.updated_at,
          );
        }
        for (const rl of snap.dbRoles) {
          this.ctx.storage.sql.exec(
            `INSERT INTO _db_roles (principal_id, roles_json, updated_at) VALUES (?, ?, ?)`,
            rl.principal_id,
            rl.roles_json,
            rl.updated_at,
          );
        }
        // Checkpoints from before `$secret` fields have no credentials: restore none.
        this.ctx.storage.sql.exec("DELETE FROM _secrets");
        this.ctx.storage.sql.exec("DELETE FROM _api_connections");
        {
          for (const sec of snap.secrets ?? []) {
            this.ctx.storage.sql.exec(
              `INSERT INTO _secrets (record_path, field_path, iv, ct, updated_at) VALUES (?, ?, ?, ?, ?)`,
              sec.record_path,
              sec.field_path,
              sec.iv,
              sec.ct,
              sec.updated_at,
            );
          }
        }
        {
          for (const c of snap.apiConnections ?? []) {
            this.ctx.storage.sql.exec(
              `INSERT INTO _api_connections (api_id, principal, iv, ct, expires_at, scopes_json, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
              c.api_id,
              c.principal,
              c.iv,
              c.ct,
              c.expires_at ?? null,
              c.scopes_json,
              c.created_at,
              c.updated_at,
            );
          }
        }
      });
      this.cachedRules = null;
      this.recordAuditSync({
        action: "checkpoint.rollback",
        resourceType: "checkpoint",
        resourceId: checkpointId,
        resourceName: row.label ?? checkpointId,
        actor: this.actorFromAuth(hydrated),
        details: { bookmark: row.bookmark, ...(row.label ? { label: row.label } : {}) },
      });
      await this.syncSiteSummaryToOrg(meta);
      return {
        restored: true,
        checkpointId,
        bookmark: row.bookmark,
        label: row.label,
        needsRestart: false,
      };
    }
  }

  /**
   * Immediately terminate this Durable Object session so a queued `onNextSessionRestoreBookmark`
   * takes effect right away instead of waiting for an unpredictable later eviction.
   */
  async abortForRestore(auth: AuthContext): Promise<void> {
    this.assertOrg(auth);
    const hydrated = this.hydrateAuth(auth);
    if (!isDatabaseDeveloper(hydrated)) {
      throw new FlamingoError(
        "FORBIDDEN_SCOPE",
        "Only a database owner/developer can rollback a database.",
      );
    }
    if (!this.pendingRollbackRestart) return;
    this.ctx.abort("checkpoint.rollback");
  }

  /**
   * Called on the fresh Durable Object session right after `abortForRestore()` completes the
   * SQLite PITR restore, ensuring the restored state is active and recording the rollback audit.
   */
  async finishRollback(
    auth: AuthContext,
    input: { checkpointId: string; bookmark: string; label: string | null },
  ): Promise<{ restored: true }> {
    const meta = this.assertOrg(auth);
    const hydrated = this.hydrateAuth(auth);
    if (!isDatabaseDeveloper(hydrated)) {
      throw new FlamingoError(
        "FORBIDDEN_SCOPE",
        "Only a database owner/developer can rollback a database.",
      );
    }
    this.recordAuditSync({
      action: "checkpoint.rollback",
      resourceType: "checkpoint",
      resourceId: input.checkpointId,
      resourceName: input.label ?? input.checkpointId,
      actor: this.actorFromAuth(hydrated),
      details: {
        bookmark: input.bookmark,
        ...(input.label ? { label: input.label } : {}),
      },
    });
    await this.syncSiteSummaryToOrg(meta).catch(() => {});
    return { restored: true };
  }

  /* ----------------------------- Display Name, Summary & Per-DB Audit Log ----------------------------- */

  async setName(name: string, actor?: AuditActor | null): Promise<void> {
    this.ctx.storage.transactionSync(() => {
      const dbMeta = this.getMetaSync();
      if (!dbMeta) return;
      const previousName = dbMeta.name;
      if (previousName === name) return;
      this.setMetaValue("name", name);
      this.recordAuditSync({
        action: "database.rename",
        resourceType: "database",
        resourceId: dbMeta.databaseId,
        resourceName: name,
        actor: actor ?? { id: null, type: "system", source: "system" },
        details: { previousName, name },
      });
    });
  }

  async recordExternalAudit(entry: {
    action: AuditAction;
    resourceType: AuditResourceType;
    resourceId: string;
    resourceName?: string | null;
    actor: AuditActor;
    details?: Record<string, unknown>;
    nowIso?: string;
  }): Promise<void> {
    if (!this.getMetaSync()) return;
    this.recordAuditSync(entry);
  }

  async summarize(
    auth: AuthContext,
    catalog: {
      ownerId: string | null;
      folderId: string | null;
      folderName: string | null;
      createdAt: string;
      isTemplate: boolean;
    },
  ): Promise<DatabaseSummary> {
    const meta = this.assertOrg(auth);
    const hydrated = this.hydrateAuth(auth);

    const totalRow = this.ctx.storage.sql
      .exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM _records")
      .toArray()[0];

    const collectionRows = this.ctx.storage.sql
      .exec<{ collection_path: string; cnt: number; last_updated: string }>(
        `SELECT collection_path, COUNT(*) AS cnt, MAX(updated_at) AS last_updated
         FROM _records
         GROUP BY collection_path
         ORDER BY cnt DESC, collection_path ASC
         LIMIT 100`,
      )
      .toArray();

    const pageRows = this.ctx.storage.sql
      .exec<{ data_json: string }>(
        "SELECT data_json FROM _records WHERE collection_path = ? ORDER BY id ASC LIMIT 100",
        RESERVED_PAGES_COLLECTION,
      )
      .toArray();
    const pages: Array<{ route: string; contentType: string }> = [];
    for (const row of pageRows) {
      try {
        const parsed = JSON.parse(row.data_json) as { route?: unknown; contentType?: unknown };
        if (typeof parsed.route === "string") {
          pages.push({
            route: parsed.route,
            contentType: typeof parsed.contentType === "string" ? parsed.contentType : "text/html",
          });
        }
      } catch {
        // Ignore malformed page JSON
      }
    }
    pages.sort((a, b) => a.route.localeCompare(b.route));

    const apis = this.ctx.storage.sql
      .exec<{ id: string }>(
        "SELECT id FROM _records WHERE collection_path = ? ORDER BY id ASC LIMIT 50",
        RESERVED_APIS_COLLECTION,
      )
      .toArray()
      .map((r) => r.id);

    const assetRow = this.ctx.storage.sql
      .exec<{ cnt: number; total_bytes: number }>(
        "SELECT COUNT(*) AS cnt, COALESCE(SUM(size_bytes), 0) AS total_bytes FROM _assets WHERE status != 'deleted'",
      )
      .toArray()[0];

    return {
      database: {
        id: meta.databaseId,
        orgId: meta.orgId,
        name: meta.name,
        ownerId: catalog.ownerId,
        folderId: catalog.folderId,
        folderName: catalog.folderName,
        createdAt: catalog.createdAt,
        rulesVersion: meta.rulesVersion,
        isTemplate: catalog.isTemplate,
      },
      extensions: this.listInstalledExtensionsInternal().map((e) => ({
        id: e.id,
        version: e.version,
        scope: e.scope,
      })),
      totalRecords: Number(totalRow?.cnt ?? 0),
      collections: collectionRows.map((r) => ({
        path: r.collection_path,
        count: Number(r.cnt),
        lastUpdatedAt: r.last_updated,
      })),
      pages,
      apis,
      assets: {
        count: Number(assetRow?.cnt ?? 0),
        totalBytes: Number(assetRow?.total_bytes ?? 0),
      },
    };
  }

  private actorFromAuth(auth: AuthContext): AuditActor {
    const claimName =
      typeof auth.claims.name === "string"
        ? auth.claims.name
        : typeof auth.claims.preferred_username === "string"
          ? auth.claims.preferred_username
          : typeof auth.claims.email === "string"
            ? auth.claims.email
            : null;
    const agent = auth.actorAgent ?? auth.agent;
    return {
      id: auth.uid,
      type: auth.principalType,
      ...(claimName ? { name: claimName } : {}),
      ...(agent?.id ? { agentId: agent.id } : {}),
      ...(agent?.name ? { agentName: agent.name } : {}),
      ...(agent?.kind ? { agentKind: agent.kind } : {}),
      ...(auth.session?.id ? { sessionId: auth.session.id } : {}),
      ...(auth.session?.participants?.length ? { participants: auth.session.participants } : {}),
    };
  }

  private recordReservedWriteAuditSync(
    auth: AuthContext,
    collectionPath: string,
    id: string,
    data: Record<string, unknown>,
    op: "create" | "update",
    nowIso: string,
  ): void {
    // Skip noisy per-record audit logs while a copy fills this database.
    if (this.getMetaValue("import_token")) return;
    if (collectionPath === RESERVED_PAGES_COLLECTION) {
      const route = typeof data.route === "string" ? data.route : id;
      const contentType = typeof data.contentType === "string" ? data.contentType : null;
      const hasAsset = Boolean(
        data.asset && typeof data.asset === "object" && "$asset" in (data.asset as Record<string, unknown>),
      );
      this.recordAuditSync({
        action: "pages.publish",
        resourceType: "page",
        resourceId: `${RESERVED_PAGES_COLLECTION}/${id}`,
        resourceName: route,
        actor: this.actorFromAuth(auth),
        details: {
          op,
          route,
          ...(contentType ? { contentType } : {}),
          storage: hasAsset ? "asset" : "inline",
        },
        nowIso,
      });
    } else if (collectionPath === RESERVED_APIS_COLLECTION) {
      const name = typeof data.name === "string" ? data.name : id;
      const baseUrl = typeof data.baseUrl === "string" ? data.baseUrl : null;
      const authType =
        data.auth && typeof data.auth === "object" && typeof (data.auth as { type?: unknown }).type === "string"
          ? ((data.auth as { type: string }).type)
          : null;
      this.recordAuditSync({
        action: "apis.install",
        resourceType: "api",
        resourceId: id,
        resourceName: name,
        actor: this.actorFromAuth(auth),
        details: {
          op,
          ...(baseUrl ? { baseUrl } : {}),
          ...(authType ? { authType } : {}),
        },
        nowIso,
      });
    }
  }

  private recordReservedDeleteAuditSync(
    auth: AuthContext,
    collectionPath: string,
    id: string,
    data: Record<string, unknown>,
  ): void {
    if (this.getMetaValue("import_token")) return;
    if (collectionPath === RESERVED_PAGES_COLLECTION) {
      const route = typeof data.route === "string" ? data.route : id;
      this.recordAuditSync({
        action: "pages.delete",
        resourceType: "page",
        resourceId: `${RESERVED_PAGES_COLLECTION}/${id}`,
        resourceName: route,
        actor: this.actorFromAuth(auth),
        details: { route },
      });
    } else if (collectionPath === RESERVED_APIS_COLLECTION) {
      const name = typeof data.name === "string" ? data.name : id;
      this.recordAuditSync({
        action: "apis.remove",
        resourceType: "api",
        resourceId: id,
        resourceName: name,
        actor: this.actorFromAuth(auth),
        details: {},
      });
    }
  }

  private recordAuditSync(entry: {
    action: AuditAction;
    resourceType: AuditResourceType;
    resourceId: string;
    resourceName?: string | null;
    actor: AuditActor;
    details?: Record<string, unknown>;
    nowIso?: string;
  }): void {
    const ts = entry.nowIso ? Date.parse(entry.nowIso) || Date.now() : Date.now();
    const createdAt = entry.nowIso ?? new Date(ts).toISOString();
    const id = createId("audit", ts);
    const actor: AuditActor = {
      id: entry.actor.id ?? null,
      type: entry.actor.type ?? "system",
      ...(entry.actor.name ? { name: entry.actor.name } : {}),
      ...(entry.actor.agentId ? { agentId: entry.actor.agentId } : {}),
      ...(entry.actor.agentName ? { agentName: entry.actor.agentName } : {}),
      ...(entry.actor.agentKind ? { agentKind: entry.actor.agentKind } : {}),
      ...(entry.actor.sessionId ? { sessionId: entry.actor.sessionId } : {}),
      ...(entry.actor.participants?.length ? { participants: entry.actor.participants } : {}),
      ...(entry.actor.source ? { source: entry.actor.source } : {}),
    };
    this.ctx.storage.sql.exec(
      `INSERT INTO _audit_log
       (id, action, resource_type, resource_id, resource_name, actor_id, actor_type, actor_name, agent_id, agent_name, agent_kind, session_id, source, actor_json, details_json, created_at, ts)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      entry.action,
      entry.resourceType,
      entry.resourceId,
      entry.resourceName ?? null,
      actor.id,
      actor.type,
      actor.name ?? null,
      actor.agentId ?? null,
      actor.agentName ?? null,
      actor.agentKind ?? null,
      actor.sessionId ?? null,
      actor.source ?? null,
      JSON.stringify(actor),
      JSON.stringify(entry.details ?? {}),
      createdAt,
      ts,
    );
  }

  async queryAuditLog(
    auth: AuthContext,
    input?: AuditLogQueryInput,
  ): Promise<AuditLogQueryResponse> {
    const meta = this.assertOrg(auth);
    const hydrated = this.hydrateAuth(auth);
    const parsed = AuditLogQuerySchema.safeParse(input ?? {});
    if (!parsed.success) {
      throw new FlamingoError(
        "INVALID_QUERY",
        `Invalid audit log query: ${parsed.error.issues.map((i) => `${i.path.join(".") || "query"}: ${i.message}`).join("; ")}`,
      );
    }
    const q = parsed.data;
    const where: string[] = [];
    const params: unknown[] = [];

    if (q.action) {
      where.push("action = ?");
      params.push(q.action);
    }
    if (q.resourceType) {
      where.push("resource_type = ?");
      params.push(q.resourceType);
    }
    if (q.resourceId) {
      where.push("resource_id = ?");
      params.push(q.resourceId);
    }
    if (q.actorId) {
      where.push("(actor_id = ? OR agent_id = ?)");
      params.push(q.actorId, q.actorId);
    }
    if (q.since) {
      const sinceMs = Date.parse(q.since);
      if (Number.isNaN(sinceMs)) {
        throw new FlamingoError("INVALID_QUERY", "'since' must be a valid ISO timestamp.");
      }
      where.push("ts >= ?");
      params.push(sinceMs);
    }
    if (q.until) {
      const untilMs = Date.parse(q.until);
      if (Number.isNaN(untilMs)) {
        throw new FlamingoError("INVALID_QUERY", "'until' must be a valid ISO timestamp.");
      }
      where.push("ts <= ?");
      params.push(untilMs);
    }
    if (q.cursor) {
      const sep = q.cursor.indexOf(":");
      const cursorTs = sep > 0 ? Number(q.cursor.slice(0, sep)) : NaN;
      const cursorId = sep > 0 ? q.cursor.slice(sep + 1) : "";
      if (!Number.isFinite(cursorTs) || !cursorId) {
        throw new FlamingoError("INVALID_QUERY", "Invalid audit log cursor.");
      }
      where.push("(ts < ? OR (ts = ? AND id < ?))");
      params.push(cursorTs, cursorTs, cursorId);
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const limitPlusOne = q.limit + 1;
    const rows = this.ctx.storage.sql
      .exec<{
        id: string;
        action: string;
        resource_type: string;
        resource_id: string;
        resource_name: string | null;
        actor_json: string;
        details_json: string;
        created_at: string;
        ts: number;
      }>(
        `SELECT id, action, resource_type, resource_id, resource_name, actor_json, details_json, created_at, ts
         FROM _audit_log
         ${whereSql}
         ORDER BY ts DESC, id DESC
         LIMIT ?`,
        ...params,
        limitPlusOne,
      )
      .toArray();

    const hasMore = rows.length > q.limit;
    const slice = hasMore ? rows.slice(0, q.limit) : rows;
    const last = slice[slice.length - 1];
    return {
      entries: slice.map((r) => ({
        id: r.id,
        orgId: meta.orgId,
        databaseId: meta.databaseId,
        action: r.action as AuditAction,
        resourceType: r.resource_type as AuditResourceType,
        resourceId: r.resource_id,
        resourceName: r.resource_name,
        actor: JSON.parse(r.actor_json) as AuditActor,
        details: JSON.parse(r.details_json) as Record<string, unknown>,
        createdAt: r.created_at,
        ts: Number(r.ts),
      })),
      nextCursor: hasMore && last ? `${last.ts}:${last.id}` : null,
    };
  }

  /* ----------------------------- Long-Poll Watch (MCP & RPC) ----------------------------- */

  /**
   * Long-poll a collection, collection-group, or recursive subtree inside `DatabaseDO` for up
   * to `timeoutMs` (capped at 30s). Supports gapless `afterSeq` replay, `returnOnFirst`
   * immediate return, and full per-record Security Rules enforcement.
   */
  async watchRecords(auth: AuthContext, req: RecordsWatchRequest): Promise<RecordsWatchResponse> {
    const isRecursive = Boolean(req.recursive);
    const isGroup = Boolean(req.collectionGroup);
    if (isRecursive && isGroup) {
      throw new FlamingoError("INVALID_QUERY", "Cannot combine 'recursive: true' and 'collectionGroup: true' in watch.");
    }

    const normalizedCol = isRecursive
      ? req.collection.replace(/^\/+|\/+$/g, "") || "*"
      : req.collection.replace(/^\/+|\/+$/g, "");
    if (!normalizedCol) {
      throw new FlamingoError("INVALID_QUERY", "Provide a collection path (or '*' with recursive: true).");
    }

    const limit = Math.min(Math.max(req.limit ?? 50, 1), MAX_QUERY_LIMIT);
    const timeoutMs = Math.min(Math.max(req.timeoutMs ?? 15_000, 0), 30_000);
    const returnOnFirst = req.returnOnFirst ?? true;
    const maxEvents = Math.min(Math.max(req.maxEvents ?? 50, 1), 100);
    const eventsFilter = req.events && req.events.length > 0 ? new Set<LiveQueryEventType>(req.events) : null;
    const wantsSnapshot = req.afterSeq === undefined ? (req.includeInitial ?? true) : false;

    const meta = this.assertOrg(auth);
    this.assertNotImportingSync(auth);
    const hydrated = this.hydrateAuth(auth);
    await this.ensureExtensionLoaded(meta, normalizedCol);
    if (wantsSnapshot) {
      await this.ensureQuota(meta, 1);
    }

    // Synchronous authorization, snapshot, and replay capture (zero awaits before waiter registration).
    const query = {
      collection: normalizedCol,
      collectionGroup: isGroup,
      recursive: isRecursive,
      where: req.where,
      orderBy: req.orderBy,
      limit,
    };
    const pageRequest: QueryRequest = { ...query, explain: false };
    const page = wantsSnapshot ? this.queryPageSync(hydrated, pageRequest) : null;
    if (!wantsSnapshot) {
      this.findAuthorizedQueryMatchesSync(hydrated, query);
    }
    const snapshotSeq = this.getMetaOrThrow().seq;

    interface RawWatchEvent {
      seq: number;
      event: LiveQueryEventType;
      target: RecordEnvelope;
      previous?: RecordEnvelope;
    }

    const replayedRaw: RawWatchEvent[] = [];
    let lastSeq = snapshotSeq;

    if (req.afterSeq !== undefined && snapshotSeq > req.afterSeq) {
      const bounds = this.ctx.storage.sql
        .exec<{ min_seq: number | null }>("SELECT MIN(seq) AS min_seq FROM _change_log")
        .toArray()[0];
      const minSeq = bounds?.min_seq ?? null;
      if (minSeq === null || req.afterSeq < minSeq - 1) {
        const skipped = snapshotSeq - req.afterSeq;
        return {
          collection: normalizedCol,
          recursive: isRecursive,
          collectionGroup: isGroup,
          lastSeq: snapshotSeq,
          snapshot: null,
          events: [],
          overflow: {
            seq: snapshotSeq,
            skipped,
            reason: "backlog_expired",
            code: "SUBSCRIPTION_OVERFLOW",
            message: `Skipped ${skipped} update(s) since seq ${req.afterSeq} because the change log compacted. Re-watch with includeInitial: true to resync.`,
            resyncRequired: true,
          },
          timedOut: false,
          reason: "overflow",
        };
      }

      const logRows = this.ctx.storage.sql
        .exec<{
          seq: number;
          collection_path: string;
          collection_name: string;
          before_json: string | null;
          after_json: string | null;
        }>(
          "SELECT seq, collection_path, collection_name, before_json, after_json FROM _change_log WHERE seq > ? AND seq <= ? ORDER BY seq ASC",
          req.afterSeq,
          snapshotSeq,
        )
        .toArray();

      const rules = this.rules();
      const ruleQuery = { limit: clampQueryLimit(limit), orderBy: req.orderBy };
      const readable = (rec: RecordEnvelope) =>
        rules.authorize({ method: "list", path: rec.path, auth: hydrated, resource: rec, query: ruleQuery }).allowed;

      for (const lr of logRows) {
        const before = lr.before_json ? (JSON.parse(lr.before_json) as RecordEnvelope) : null;
        const after = lr.after_json ? (JSON.parse(lr.after_json) as RecordEnvelope) : null;
        const docPath = after?.path ?? before?.path ?? "";
        const matchesScope = isRecursive
          ? matchesSubtreePrefix(normalizedCol, docPath)
          : isGroup
            ? lr.collection_name === normalizedCol
            : lr.collection_path === normalizedCol;
        if (!matchesScope) continue;
        const matchedBefore = before !== null && matchesWhere(before, req.where);
        const matchedAfter = after !== null && matchesWhere(after, req.where);
        if (!matchedBefore && !matchedAfter) continue;
        const inBefore = matchedBefore && readable(before!);
        const inAfter = matchedAfter && readable(after!);
        const event = classifyMembershipChange(before, after, inBefore, inAfter);
        if (!event) continue;
        if (eventsFilter && !eventsFilter.has(event)) continue;
        replayedRaw.push({
          seq: lr.seq,
          event,
          target: inAfter ? after! : before!,
          ...(event === "update" ? { previous: before! } : {}),
        });
        lastSeq = lr.seq;
        if (returnOnFirst || replayedRaw.length >= maxEvents) break;
      }
    }

    const expandRawEvents = async (rawEvents: readonly RawWatchEvent[]): Promise<RecordsWatchEvent[]> => {
      const out: RecordsWatchEvent[] = [];
      for (const item of rawEvents) {
        const record = await this.expandRecordAssets(item.target, hydrated);
        this.chargeUsageSync(hydrated, "rt.event", 1);
        out.push({
          seq: item.seq,
          event: item.event,
          record,
          ...(item.previous ? { previous: item.previous } : {}),
        });
      }
      return out;
    };

    // Fast path 1: replayed events already satisfy returnOnFirst or maxEvents.
    if (replayedRaw.length > 0 && (returnOnFirst || replayedRaw.length >= maxEvents)) {
      const events = await expandRawEvents(replayedRaw);
      return {
        collection: normalizedCol,
        recursive: isRecursive,
        collectionGroup: isGroup,
        lastSeq,
        snapshot: null,
        events,
        overflow: null,
        timedOut: false,
        reason: returnOnFirst ? "event" : "max_events",
      };
    }

    // Fast path 2: initial snapshot has matching records and caller wants immediate return on data.
    if (page !== null && page.pageSlice.length > 0 && returnOnFirst && !eventsFilter) {
      const initial = await this.finishQueryPage(hydrated, pageRequest, page);
      return {
        collection: normalizedCol,
        recursive: isRecursive,
        collectionGroup: isGroup,
        lastSeq: snapshotSeq,
        snapshot: {
          seq: snapshotSeq,
          records: initial.records,
          ...(initial.nextCursor ? { truncated: true } : {}),
        },
        events: [],
        overflow: null,
        timedOut: false,
        reason: "snapshot",
      };
    }

    // Fast path 3: timeoutMs === 0 (non-blocking check).
    if (timeoutMs === 0) {
      const snapshot = page
        ? (() =>
            this.finishQueryPage(hydrated, pageRequest, page).then((initial) => ({
              seq: snapshotSeq,
              records: initial.records,
              ...(initial.nextCursor ? { truncated: true } : {}),
            })))()
        : Promise.resolve(null);
      const [resolvedSnapshot, events] = await Promise.all([snapshot, expandRawEvents(replayedRaw)]);
      return {
        collection: normalizedCol,
        recursive: isRecursive,
        collectionGroup: isGroup,
        lastSeq: Math.max(snapshotSeq, lastSeq),
        snapshot: resolvedSnapshot,
        events,
        overflow: null,
        timedOut: true,
        reason: "timeout",
      };
    }

    // Register long-poll waiter BEFORE awaiting snapshot/replay expansion so zero writes are missed.
    let resolveWait!: (reason: RecordsWatchStopReason) => void;
    const waitPromise = new Promise<RecordsWatchStopReason>((resolve) => {
      resolveWait = resolve;
    });

    const waiter: LongPollWaiter = {
      auth: hydrated,
      collection: normalizedCol,
      collectionGroup: isGroup,
      recursive: isRecursive,
      where: req.where,
      orderBy: req.orderBy,
      limit,
      afterSeq: snapshotSeq,
      lastSeq: Math.max(snapshotSeq, lastSeq),
      eventsFilter,
      returnOnFirst,
      remainingMaxEvents: Math.max(1, maxEvents - replayedRaw.length),
      events: [],
      resolved: false,
      resolve: (reason) => {
        if (waiter.resolved) return;
        waiter.resolved = true;
        this.longPollWaiters.delete(waiter);
        resolveWait(reason);
      },
    };
    this.longPollWaiters.add(waiter);

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      timer = setTimeout(() => waiter.resolve("timeout"), timeoutMs);
      const resolvedSnapshot = page
        ? await this.finishQueryPage(hydrated, pageRequest, page).then((initial) => ({
            seq: snapshotSeq,
            records: initial.records,
            ...(initial.nextCursor ? { truncated: true } : {}),
          }))
        : null;
      const replayedEvents = replayedRaw.length > 0 ? await expandRawEvents(replayedRaw) : [];

      const reason = await waitPromise;
      const allEvents = [...replayedEvents, ...waiter.events];
      return {
        collection: normalizedCol,
        recursive: isRecursive,
        collectionGroup: isGroup,
        lastSeq: waiter.lastSeq,
        snapshot: resolvedSnapshot,
        events: allEvents,
        overflow: null,
        timedOut: reason === "timeout",
        reason,
      };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      waiter.resolved = true;
      this.longPollWaiters.delete(waiter);
    }
  }

  /* ----------------------------- Hibernating WebSocket LiveQuery ----------------------------- */

  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 426 });
    }
    const meta = this.getMetaOrThrow();
    try {
      this.assertNotImportingSync(null);
    } catch (err) {
      return jsonError(err);
    }
    const preAuthHeader = request.headers.get("X-Flamingo-PreAuth");
    const preAuth = preAuthHeader ? (JSON.parse(preAuthHeader) as AuthContext) : null;
    if (!preAuth || preAuth.orgId !== meta.orgId || !isAuthenticatedOrgMember(preAuth)) {
      return jsonError(
        new FlamingoError(
          "UNAUTHENTICATED",
          "A signed-in member of this organization is required for realtime connections.",
        ),
      );
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
    const socketId = createId("key");

    this.pruneDeadSocketsSync();
    this.ctx.acceptWebSocket(server, [socketId]);
    const attachment: WsAttachment = {
      socketId,
      orgId: meta.orgId,
      connectedAt: Date.now(),
      origin: new URL(request.url).origin,
    };
    server.serializeAttachment(attachment);
    // The verified caller, in full (claims included): rules see the same `request.auth` as over HTTP.
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO _live_sockets (socket_id, auth_json, created_at) VALUES (?, ?, ?)",
      socketId,
      JSON.stringify(preAuth),
      Date.now(),
    );
    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const attachment = ws.deserializeAttachment() as WsAttachment | null;
    if (!attachment) return;

    const text = typeof message === "string" ? message : new TextDecoder().decode(message);
    let frame: LiveQueryClientFrame;
    try {
      frame = JSON.parse(text) as LiveQueryClientFrame;
    } catch {
      this.sendWsFrame(ws, { op: "error", code: "INVALID_QUERY", message: "Invalid JSON frame." });
      return;
    }

    if (frame.op === "ping") {
      this.sendWsFrame(ws, { op: "pong" });
      return;
    }

    if (frame.op === "auth") {
      const meta = this.getMetaOrThrow();
      try {
        const freshAuth = await resolveAuthContext(this.env, {
          orgId: meta.orgId,
          databaseId: meta.databaseId,
          token: frame.token,
          origin: attachment.origin,
          sessionId: frame.sessionId,
        });
        if (!isAuthenticatedOrgMember(freshAuth) || freshAuth.orgId !== meta.orgId) {
          throw new FlamingoError(
            "UNAUTHENTICATED",
            "Realtime connection requires a signed-in member of this organization.",
          );
        }
        assertDatabaseGrant(freshAuth, meta.databaseId);
        const existingAuth = this.socketAuth(attachment);
        if (existingAuth && existingAuth.uid !== freshAuth.uid) {
          // Changing principal on a live socket must never inherit the prior caller's subscriptions.
          this.ctx.storage.sql.exec(
            "DELETE FROM _live_subscriptions WHERE socket_id = ?",
            attachment.socketId,
          );
          this.clearLiveSubTrackingSync(attachment.socketId);
          const keyPrefix = `${attachment.socketId}:`;
          for (const k of this.subRateState.keys()) {
            if (k.startsWith(keyPrefix)) this.subRateState.delete(k);
          }
          for (const k of this.pendingSnapshots.keys()) {
            if (k.startsWith(keyPrefix)) this.pendingSnapshots.delete(k);
          }
        }
        this.updateSocketAuthSync(attachment.socketId, freshAuth);
        attachment.authExpiredNotified = false;
        attachment.grantRevokedNotified = false;
        ws.serializeAttachment(attachment);
        this.sendWsFrame(ws, {
          op: "auth_ok",
          principalId: freshAuth.uid,
          expiresAt: freshAuth.expiresAt ?? null,
        });
      } catch (err) {
        const flg = toFlamingoError(err);
        this.sendWsFrame(ws, {
          op: "error",
          code: flg.code,
          message: flg.message,
          hint: flg.hint,
        });
      }
      return;
    }

    if (frame.op === "presence") {
      let auth: AuthContext;
      try {
        auth = await this.refreshSocketMemberAuth(attachment, this.getMetaOrThrow().databaseId);
      } catch (err) {
        const flg = toFlamingoError(err);
        this.sendWsFrame(ws, { op: "error", code: flg.code, message: flg.message, hint: flg.hint });
        return;
      }
      const claimName =
        typeof auth.claims.name === "string" && auth.claims.name.trim()
          ? auth.claims.name.trim()
          : typeof auth.claims.preferred_username === "string" &&
              auth.claims.preferred_username.trim()
            ? auth.claims.preferred_username.trim()
            : null;
      const clientName =
        typeof frame.name === "string" && frame.name.trim()
          ? frame.name.trim().slice(0, 80)
          : null;
      const fallbackId = auth.uid
        ? auth.uid.length > 18
          ? `${auth.uid.slice(0, 12)}…`
          : auth.uid
        : "Guest";
      const displayName = (claimName ?? clientName ?? fallbackId).slice(0, 80);
      const presenceId = auth.uid ?? attachment.socketId;
      const page =
        typeof frame.page === "string" && frame.page.trim()
          ? frame.page.trim().slice(0, 512)
          : "/";

      attachment.presence = {
        id: presenceId,
        uid: auth.uid,
        name: displayName,
        initials: computeInitials(displayName),
        page,
        joinedAt: attachment.presence?.joinedAt ?? Date.now(),
      };
      ws.serializeAttachment(attachment);
      this.broadcastPresence();
      return;
    }

    if (frame.op === "unsubscribe") {
      this.ctx.storage.sql.exec(
        "DELETE FROM _live_subscriptions WHERE socket_id = ? AND sub_id = ?",
        attachment.socketId,
        frame.subId,
      );
      this.clearLiveSubTrackingSync(attachment.socketId, frame.subId);
      this.subRateState.delete(`${attachment.socketId}:${frame.subId}`);
      this.pendingSnapshots.delete(`${attachment.socketId}:${frame.subId}`);
      this.sendWsFrame(ws, { op: "unsubscribed", subId: frame.subId });
      return;
    }

    if (frame.op === "subscribe") {
      const isRecursive = Boolean(frame.recursive);
      const isGroup = Boolean(frame.collectionGroup);
      if (isRecursive && isGroup) {
        this.sendWsFrame(ws, {
          op: "error",
          subId: frame.subId,
          code: "INVALID_QUERY",
          message: "Cannot combine 'recursive: true' and 'collectionGroup: true' in a subscription.",
        });
        return;
      }

      const normalizedCol = isRecursive
        ? frame.collection.replace(/^\/+|\/+$/g, "") || "*"
        : frame.collection.replace(/^\/+|\/+$/g, "");
      const maxEventsPerSec = Math.min(
        Math.max(frame.maxEventsPerSecond ?? DEFAULT_SUB_MAX_EVENTS_PER_SEC, 1),
        1000,
      );

      // A listener is a query: `allow list` must hold for every matching document before it registers.
      const query = {
        collection: normalizedCol,
        collectionGroup: isGroup,
        recursive: isRecursive,
        where: frame.where,
        orderBy: frame.orderBy,
        limit: frame.limit ?? 50,
      };
      const sendError = (err: unknown) => {
        const flamingoErr = toFlamingoError(err);
        this.sendWsFrame(ws, {
          op: "error",
          subId: frame.subId,
          code: flamingoErr.code,
          message: flamingoErr.message,
          hint: flamingoErr.hint,
        });
      };
      const wantsSnapshot = Boolean(frame.includeInitial) && frame.afterSeq === undefined;
      try {
        const meta = this.getMetaOrThrow();
        await this.refreshSocketMemberAuth(attachment, meta.databaseId);
        await this.ensureExtensionLoaded(meta, normalizedCol);
        if (wantsSnapshot) {
          await this.ensureQuota(meta, 1);
        }
      } catch (err) {
        sendError(err);
        return;
      }

      // From here to registration nothing awaits: the authorization, the snapshot and its `seq`
      // describe one state of the database, and every later change reaches the subscription.
      let auth: AuthContext;
      try {
        auth = this.liveAuth(attachment);
      } catch (err) {
        sendError(err);
        return;
      }
      const pageRequest: QueryRequest = { ...query, explain: false };
      let page: QueryPage | null = null;
      let initialMatchedPaths: string[] = [];
      const readDeps = new Set<string>();
      const onRead = (depPath: string) => {
        readDeps.add(depPath);
      };
      try {
        if (wantsSnapshot) {
          page = this.queryPageSync(auth, pageRequest, onRead);
          initialMatchedPaths = page.pageSlice.map((r) => r.path);
        } else {
          const found = this.findAuthorizedQueryMatchesSync(auth, query, onRead);
          initialMatchedPaths = found.matched.map((r) => r.path);
        }
      } catch (err) {
        sendError(err);
        return;
      }
      const snapshotSeq = this.getMetaOrThrow().seq;
      const subKey = `${attachment.socketId}:${frame.subId}`;

      // Live delivery starts after `after_seq`, the state at registration: the snapshot covers
      // everything up to it, and an `afterSeq` resume replays exactly (afterSeq, after_seq].
      const queryHash = computeQueryHash(normalizedCol, isGroup, frame.where, isRecursive);
      this.ctx.storage.sql.exec(
        `INSERT OR REPLACE INTO _live_subscriptions
         (socket_id, sub_id, collection_path, collection_group, recursive, max_events_per_sec, query_hash, filter_json, created_at, after_seq)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        attachment.socketId,
        frame.subId,
        normalizedCol,
        isGroup ? 1 : 0,
        isRecursive ? 1 : 0,
        maxEventsPerSec,
        queryHash,
        JSON.stringify({ where: frame.where, orderBy: frame.orderBy, limit: frame.limit }),
        Date.now(),
        snapshotSeq,
      );
      this.clearLiveSubTrackingSync(attachment.socketId, frame.subId);
      this.recordLiveSubDepsSync(attachment.socketId, frame.subId, readDeps);
      if (wantsSnapshot) {
        for (const recPath of initialMatchedPaths) {
          this.setLiveSubMemberSync(attachment.socketId, frame.subId, recPath, true);
        }
      }
      this.subRateState.delete(subKey);
      // A new registration under this subId supersedes any snapshot still being prepared for an older one.
      const pending: PendingSnapshot | null = page ? { seq: snapshotSeq, frames: [] } : null;
      if (pending) this.pendingSnapshots.set(subKey, pending);
      else this.pendingSnapshots.delete(subKey);
      this.sendWsFrame(ws, { op: "subscribed", subId: frame.subId, queryHash });

      if (frame.afterSeq !== undefined) {
        const meta = this.getMetaOrThrow();
        if (meta.seq > frame.afterSeq) {
          const bounds = this.ctx.storage.sql
            .exec<{ min_seq: number | null }>("SELECT MIN(seq) AS min_seq FROM _change_log")
            .toArray()[0];
          const minSeq = bounds?.min_seq ?? null;
          if (minSeq === null || frame.afterSeq < minSeq - 1) {
            const skipped = meta.seq - frame.afterSeq;
            this.sendWsFrame(ws, {
              op: "overflow",
              subId: frame.subId,
              seq: meta.seq,
              skipped,
              reason: "backlog_expired",
              code: "SUBSCRIPTION_OVERFLOW",
              message: `Skipped ${skipped} update(s) since seq ${frame.afterSeq} because the change log compacted. Re-subscribe with includeInitial: true to resync.`,
              resyncRequired: true,
            });
            return;
          }

          const logRows = this.ctx.storage.sql
            .exec<{
              seq: number;
              collection_path: string;
              collection_name: string;
              before_json: string | null;
              after_json: string | null;
            }>(
              "SELECT seq, collection_path, collection_name, before_json, after_json FROM _change_log WHERE seq > ? AND seq <= ? ORDER BY seq ASC",
              frame.afterSeq,
              snapshotSeq,
            )
            .toArray();
          const replayChanges: LiveQueryChange[] = [];
          for (const lr of logRows) {
            const before = lr.before_json ? (JSON.parse(lr.before_json) as RecordEnvelope) : null;
            const after = lr.after_json ? (JSON.parse(lr.after_json) as RecordEnvelope) : null;
            const docPath = after?.path ?? before?.path ?? "";
            const matchesScope = isRecursive
              ? matchesSubtreePrefix(normalizedCol, docPath)
              : isGroup
                ? lr.collection_name === normalizedCol
                : lr.collection_path === normalizedCol;
            if (!matchesScope) continue;
            replayChanges.push({
              collectionPath: lr.collection_path,
              collectionName: lr.collection_name,
              seq: lr.seq,
              before,
              after,
            });
          }
          let overflowed = false;
          if (replayChanges.length > 0) {
            overflowed = await this.dispatchLiveQueryChanges(replayChanges, {
              onlySocketId: attachment.socketId,
              onlySubId: frame.subId,
              replay: true,
            });
          }
          if (overflowed) return;
        }
        // Replay finished cleanly (or 0 missed changes): confirm cache is caught up to snapshotSeq
        // and seed delivered-member tracking so future related-record changes emit leave/enter.
        for (const recPath of initialMatchedPaths) {
          this.setLiveSubMemberSync(attachment.socketId, frame.subId, recPath, true);
        }
        this.sendWsFrame(ws, { op: "synced", subId: frame.subId, seq: snapshotSeq });
        return;
      }

      if (page && pending) {
        try {
          const initial = await this.finishQueryPage(auth, pageRequest, page, attachment.origin);
          // Superseded (re-subscribed or unsubscribed) while expanding: this snapshot is obsolete.
          if (this.pendingSnapshots.get(subKey) !== pending) return;
          this.sendWsFrame(ws, {
            op: "snapshot",
            subId: frame.subId,
            seq: snapshotSeq,
            records: initial.records,
            ...(initial.nextCursor ? { truncated: true } : {}),
          });
          for (const queued of pending.frames) this.sendWsFrame(ws, queued);
          this.pendingSnapshots.delete(subKey);
        } catch (err) {
          if (this.pendingSnapshots.get(subKey) !== pending) return;
          this.pendingSnapshots.delete(subKey);
          this.ctx.storage.sql.exec(
            "DELETE FROM _live_subscriptions WHERE socket_id = ? AND sub_id = ?",
            attachment.socketId,
            frame.subId,
          );
          this.clearLiveSubTrackingSync(attachment.socketId, frame.subId);
          sendError(err);
        }
      }
    }
  }

  override async webSocketClose(ws: WebSocket): Promise<void> {
    this.cleanupSocket(ws);
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    this.cleanupSocket(ws);
  }

  private cleanupSocket(ws: WebSocket): void {
    const attachment = ws.deserializeAttachment() as WsAttachment | null;
    if (!attachment) return;
    this.ctx.storage.sql.exec(
      "DELETE FROM _live_subscriptions WHERE socket_id = ?",
      attachment.socketId,
    );
    this.clearLiveSubTrackingSync(attachment.socketId);
    const keyPrefix = `${attachment.socketId}:`;
    for (const k of this.subRateState.keys()) {
      if (k.startsWith(keyPrefix)) this.subRateState.delete(k);
    }
    for (const k of this.pendingSnapshots.keys()) {
      if (k.startsWith(keyPrefix)) this.pendingSnapshots.delete(k);
    }
    const durationSec = Math.max(1, Math.round((Date.now() - attachment.connectedAt) / 1000));
    const auth = this.socketAuth(attachment);
    if (auth) {
      this.chargeUsageSync(auth, "rt.conn_sec", durationSec, false);
    }
    this.ctx.storage.sql.exec("DELETE FROM _live_sockets WHERE socket_id = ?", attachment.socketId);
    this.socketAuthCache.delete(attachment.socketId);
    if (attachment.presence) {
      this.broadcastPresence(attachment.socketId);
    }
  }

  private broadcastPresence(excludeSocketId?: string): void {
    const sockets = this.ctx.getWebSockets();
    const byId = new Map<string, PresenceViewer>();
    const targets: Array<{ ws: WebSocket; selfId: string }> = [];

    for (const sock of sockets) {
      const att = sock.deserializeAttachment() as WsAttachment | null;
      if (!att?.presence) continue;
      if (excludeSocketId && att.socketId === excludeSocketId) continue;
      targets.push({ ws: sock, selfId: att.presence.id });

      const existing = byId.get(att.presence.id);
      if (existing) {
        existing.tabs += 1;
        if (att.presence.joinedAt < existing.joinedAt) {
          existing.joinedAt = att.presence.joinedAt;
        }
        existing.page = att.presence.page;
      } else {
        byId.set(att.presence.id, {
          id: att.presence.id,
          uid: att.presence.uid,
          name: att.presence.name,
          initials: att.presence.initials,
          page: att.presence.page,
          tabs: 1,
          joinedAt: att.presence.joinedAt,
        });
      }
    }

    if (targets.length === 0) return;

    const viewers = [...byId.values()].sort(
      (a, b) => a.joinedAt - b.joinedAt || a.name.localeCompare(b.name),
    );
    for (const target of targets) {
      this.sendWsFrame(target.ws, {
        op: "presence",
        viewers,
        selfId: target.selfId,
      });
    }
  }

  private sendWsFrame(ws: WebSocket, frame: LiveQueryServerFrame): void {
    try {
      ws.send(JSON.stringify(frame));
    } catch {
      // socket already closed
    }
  }

  /**
   * Canonical queryHash-deduplicated 5-event LiveQuery dispatcher across hibernating WebSockets.
   * Supports exact collections, collection groups, recursive subtree prefixes, and per-subscription
   * rate-limit overflow protection (reporting exact skipped update counts via `op: "overflow"`).
   */
  private dispatchLiveQueryChanges(
    changes: readonly LiveQueryChange[],
    filter?: { onlySocketId?: string; onlySubId?: string; replay?: boolean },
  ): Promise<boolean> {
    // One dispatch at a time, in call order: events reach every listener in `seq` order even
    // when asset expansion takes longer for some of them.
    const run = this.dispatchChain.then(() => this.dispatchLiveQueryChangesNow(changes, filter));
    this.dispatchChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private clearLiveSubTrackingSync(socketId: string, subId?: string): void {
    if (subId !== undefined) {
      this.ctx.storage.sql.exec(
        "DELETE FROM _live_sub_deps WHERE socket_id = ? AND sub_id = ?",
        socketId,
        subId,
      );
      this.ctx.storage.sql.exec(
        "DELETE FROM _live_sub_members WHERE socket_id = ? AND sub_id = ?",
        socketId,
        subId,
      );
    } else {
      this.ctx.storage.sql.exec("DELETE FROM _live_sub_deps WHERE socket_id = ?", socketId);
      this.ctx.storage.sql.exec("DELETE FROM _live_sub_members WHERE socket_id = ?", socketId);
    }
  }

  private recordLiveSubDepsSync(socketId: string, subId: string, deps: Iterable<string>): void {
    for (const depPath of deps) {
      this.ctx.storage.sql.exec(
        "INSERT OR IGNORE INTO _live_sub_deps (socket_id, sub_id, dep_path) VALUES (?, ?, ?)",
        socketId,
        subId,
        depPath,
      );
    }
  }

  private setLiveSubMemberSync(socketId: string, subId: string, recordPath: string, present: boolean): void {
    if (present) {
      this.ctx.storage.sql.exec(
        "INSERT OR IGNORE INTO _live_sub_members (socket_id, sub_id, record_path) VALUES (?, ?, ?)",
        socketId,
        subId,
        recordPath,
      );
    } else {
      this.ctx.storage.sql.exec(
        "DELETE FROM _live_sub_members WHERE socket_id = ? AND sub_id = ? AND record_path = ?",
        socketId,
        subId,
        recordPath,
      );
    }
  }

  private isLiveSubMemberSync(socketId: string, subId: string, recordPath: string): boolean {
    const row = this.ctx.storage.sql
      .exec<{ c: number }>(
        "SELECT 1 AS c FROM _live_sub_members WHERE socket_id = ? AND sub_id = ? AND record_path = ? LIMIT 1",
        socketId,
        subId,
        recordPath,
      )
      .toArray()[0];
    return Boolean(row);
  }

  private listCandidateRecordsForSubSync(sub: {
    collection_path: string;
    collection_group: number;
    recursive: number;
  }): RecordEnvelope[] {
    type SubRecordRow = Parameters<DatabaseDO["rowToRecord"]>[0];
    let rows: SubRecordRow[];
    if (sub.recursive === 1) {
      if (sub.collection_path === "*" || !sub.collection_path) {
        rows = this.ctx.storage.sql.exec<SubRecordRow>("SELECT * FROM _records").toArray();
      } else {
        rows = this.ctx.storage.sql
          .exec<SubRecordRow>(
            "SELECT * FROM _records WHERE path = ? OR (path >= ? AND path < ?)",
            sub.collection_path,
            ...subtreeRange(sub.collection_path),
          )
          .toArray();
      }
    } else if (sub.collection_group === 1) {
      rows = this.ctx.storage.sql
        .exec<SubRecordRow>("SELECT * FROM _records WHERE collection_name = ?", sub.collection_path)
        .toArray();
    } else {
      rows = this.ctx.storage.sql
        .exec<SubRecordRow>("SELECT * FROM _records WHERE collection_path = ?", sub.collection_path)
        .toArray();
    }
    return rows.map((row) => this.rowToRecord(row));
  }

  private async dispatchLiveQueryChangesNow(
    changes: readonly LiveQueryChange[],
    filter?: { onlySocketId?: string; onlySubId?: string; replay?: boolean },
  ): Promise<boolean> {
    if (changes.length === 0) return false;
    const liveSockets = this.ctx.getWebSockets();
    const hasWaiters = !filter?.replay && this.longPollWaiters.size > 0;
    if (liveSockets.length === 0 && !hasWaiters) return false;

    if (hasWaiters) {
      await this.notifyLongPollWaiters(changes);
    }
    if (liveSockets.length === 0) return false;

    const socketById = new Map<string, { ws: WebSocket; att: WsAttachment }>();
    const memberLookups = new Map<string, { orgId: string; uid: string }>();
    for (const ws of liveSockets) {
      const att = ws.deserializeAttachment() as WsAttachment | null;
      if (!att) continue;
      socketById.set(att.socketId, { ws, att });
      const raw = this.socketAuth(att);
      if (raw && raw.principalType !== "service" && raw.uid && !memberLookups.has(raw.uid)) {
        memberLookups.set(raw.uid, { orgId: raw.orgId, uid: raw.uid });
      }
    }

    const dbMeta = this.getMetaSync();
    const databaseId = dbMeta?.databaseId ?? "";
    const memberByUid = new Map<string, MemberContext | null>();
    if (memberLookups.size > 0) {
      await Promise.all(
        [...memberLookups.values()].map(async ({ orgId, uid }) => {
          const member = await this.env.MEMBER_DO.getByName(
            doNames.member(orgId, uid),
          ).getMemberContext();
          memberByUid.set(uid, member);
        }),
      );
    }

    const nowMs = Date.now();
    // Track overflow notifications to emit once per subscription at the end of a batch
    const batchOverflow = new Map<
      string,
      { ws: WebSocket; subId: string; maxPerSec: number; skippedInBatch: number; lastSeq: number }
    >();

    const resolveLiveSubAuth = (target: { ws: WebSocket; att: WsAttachment }): AuthContext | null => {
      const rawSubAuth = this.socketAuth(target.att);
      if (!rawSubAuth) return null;
      if (this.isAuthExpired(rawSubAuth, nowMs)) {
        if (!target.att.authExpiredNotified) {
          target.att.authExpiredNotified = true;
          target.ws.serializeAttachment(target.att);
          this.sendWsFrame(target.ws, {
            op: "error",
            code: "TOKEN_EXPIRED",
            message:
              "Authentication token has expired. Send { op: 'auth', token } with a fresh token to resume.",
          });
        }
        return null;
      }
      const refreshed = this.applyFreshMember(
        rawSubAuth,
        rawSubAuth.uid ? (memberByUid.get(rawSubAuth.uid) ?? null) : null,
        databaseId,
      );
      if (!refreshed.ok) {
        if (!target.att.grantRevokedNotified) {
          target.att.grantRevokedNotified = true;
          target.ws.serializeAttachment(target.att);
          this.sendWsFrame(target.ws, {
            op: "error",
            code: refreshed.error.code,
            message: refreshed.error.message,
            hint: refreshed.error.hint,
          });
        }
        return null;
      }
      if (refreshed.changed) {
        this.updateSocketAuthSync(target.att.socketId, refreshed.auth);
      }
      if (target.att.grantRevokedNotified) {
        target.att.grantRevokedNotified = false;
        target.ws.serializeAttachment(target.att);
      }
      return this.hydrateAuth(refreshed.auth);
    };

    const deliverLiveEvent = async (opts: {
      target: { ws: WebSocket; att: WsAttachment };
      socketId: string;
      subId: string;
      maxEventsPerSec: number;
      subAuth: AuthContext;
      seq: number;
      event: LiveQueryEventType;
      payloadRecord: RecordEnvelope;
      previousRecord?: RecordEnvelope;
      clientMutationId?: string;
    }): Promise<boolean> => {
      const rateKey = `${opts.socketId}:${opts.subId}`;
      const maxPerSec = Math.max(1, opts.maxEventsPerSec || DEFAULT_SUB_MAX_EVENTS_PER_SEC);
      let rate = this.subRateState.get(rateKey);
      if (!rate) {
        rate = {
          windowStartMs: nowMs,
          sentInWindow: 0,
          skippedInWindow: 0,
          reportedSkipped: 0,
          lastSkippedSeq: 0,
        };
        this.subRateState.set(rateKey, rate);
      } else if (nowMs - rate.windowStartMs >= SUB_RATE_WINDOW_MS) {
        const unreported = rate.skippedInWindow - rate.reportedSkipped;
        if (unreported > 0) {
          this.sendWsFrame(opts.target.ws, {
            op: "overflow",
            subId: opts.subId,
            seq: rate.lastSkippedSeq,
            skipped: unreported,
            reason: "rate_limit",
            code: "SUBSCRIPTION_OVERFLOW",
            message: `Skipped ${unreported} update(s) because subscription exceeded ${maxPerSec} events/s. Resync required.`,
            resyncRequired: true,
          });
        }
        rate.windowStartMs = nowMs;
        rate.sentInWindow = 0;
        rate.skippedInWindow = 0;
        rate.reportedSkipped = 0;
        rate.lastSkippedSeq = 0;
      }

      if (rate.sentInWindow >= maxPerSec) {
        rate.skippedInWindow += 1;
        rate.lastSkippedSeq = opts.seq;
        const existingOv = batchOverflow.get(rateKey);
        if (existingOv) {
          existingOv.skippedInBatch += 1;
          existingOv.lastSeq = opts.seq;
        } else {
          batchOverflow.set(rateKey, {
            ws: opts.target.ws,
            subId: opts.subId,
            maxPerSec,
            skippedInBatch: 1,
            lastSeq: opts.seq,
          });
        }
        return false;
      }

      const record = await this.expandRecordAssets(opts.payloadRecord, opts.subAuth, opts.target.att.origin);
      rate.sentInWindow += 1;
      const eventFrame: LiveQueryServerFrame = {
        op: "event",
        subId: opts.subId,
        seq: opts.seq,
        event: opts.event,
        record,
        ...(opts.event === "update" && opts.previousRecord ? { previous: opts.previousRecord } : {}),
        ...(opts.clientMutationId ? { clientMutationId: opts.clientMutationId } : {}),
      };
      const pending = this.pendingSnapshots.get(rateKey);
      if (!pending) {
        this.sendWsFrame(opts.target.ws, eventFrame);
      } else if (opts.seq > pending.seq) {
        // Sent after the snapshot, in order; changes already in the snapshot are dropped.
        pending.frames.push(eventFrame);
      }
      this.chargeUsageSync(opts.subAuth, "rt.event", 1);
      return true;
    };

    for (const change of changes) {
      const { collectionPath, collectionName, seq, before, after } = change;
      const targetPath = after?.path ?? before?.path ?? "";

      const subs = this.ctx.storage.sql
        .exec<{
          socket_id: string;
          sub_id: string;
          max_events_per_sec: number;
          query_hash: string;
          filter_json: string;
          after_seq: number;
        }>(
          `SELECT socket_id, sub_id, max_events_per_sec, query_hash, filter_json, after_seq
           FROM _live_subscriptions
           WHERE (recursive = 0 AND collection_group = 0 AND collection_path = ?)
              OR (recursive = 0 AND collection_group = 1 AND collection_path = ?)
              OR (recursive = 1 AND (collection_path = '*' OR ? = collection_path
                  OR substr(?, 1, length(collection_path) + 1) = collection_path || '/'))`,
          collectionPath,
          collectionName,
          targetPath,
          targetPath,
        )
        .toArray();

      // Deduplicate `where` matching once per unique queryHash (it covers collection + where only).
      const filterByQueryHash = new Map<string, { matchedBefore: boolean; matchedAfter: boolean }>();

      for (const sub of subs) {
        if (filter?.onlySocketId && sub.socket_id !== filter.onlySocketId) continue;
        if (filter?.onlySubId && sub.sub_id !== filter.onlySubId) continue;
        if (!filter?.replay && seq <= sub.after_seq) continue;

        const target = socketById.get(sub.socket_id);
        if (!target) continue;

        const parsed = JSON.parse(sub.filter_json) as {
          where?: QueryWhere;
          orderBy?: OrderByClause[];
          limit?: number;
        };
        let subFilter = filterByQueryHash.get(sub.query_hash);
        if (!subFilter) {
          subFilter = {
            matchedBefore: before !== null && matchesWhere(before, parsed.where),
            matchedAfter: after !== null && matchesWhere(after, parsed.where),
          };
          filterByQueryHash.set(sub.query_hash, subFilter);
        }
        const wasMember = !filter?.replay && this.isLiveSubMemberSync(sub.socket_id, sub.sub_id, targetPath);
        if (!wasMember && !subFilter.matchedBefore && !subFilter.matchedAfter) continue;

        const subAuth = resolveLiveSubAuth(target);
        if (!subAuth) continue;

        // A document belongs to a listener only while it matches the filter AND satisfies `allow list`
        // for that subscriber (with its own `request.query`); losing either makes it `leave`
        // without revealing the new contents.
        const query = { limit: clampQueryLimit(parsed.limit ?? 50), orderBy: parsed.orderBy };
        const depPaths = new Set<string>();
        const onRead = (depPath: string) => {
          depPaths.add(depPath);
        };
        const readable = (rec: RecordEnvelope) =>
          // The active rules as of this event (a rules change can land while earlier events expand).
          this.rulesForPath(rec.path).authorize({
            method: "list",
            path: rec.path,
            auth: subAuth,
            resource: rec,
            query,
            onRead,
          }).allowed;
        const inBefore = before !== null && (wasMember || (subFilter.matchedBefore && readable(before)));
        const inAfter = after !== null && subFilter.matchedAfter && readable(after);
        if (depPaths.size > 0) {
          this.recordLiveSubDepsSync(sub.socket_id, sub.sub_id, depPaths);
        }
        const event = classifyMembershipChange(before, after, inBefore, inAfter);
        if (!event) continue;

        const delivered = await deliverLiveEvent({
          target,
          socketId: sub.socket_id,
          subId: sub.sub_id,
          maxEventsPerSec: sub.max_events_per_sec,
          subAuth,
          seq,
          event,
          payloadRecord: inAfter ? after! : before!,
          previousRecord: event === "update" ? before! : undefined,
          clientMutationId: change.clientMutationId,
        });
        if (delivered && !filter?.replay) {
          if (event === "create" || event === "enter") {
            this.setLiveSubMemberSync(sub.socket_id, sub.sub_id, targetPath, true);
          } else if (event === "delete" || event === "leave") {
            this.setLiveSubMemberSync(sub.socket_id, sub.sub_id, targetPath, false);
          }
        }
      }

      // #16267: Re-evaluate any subscription whose Security Rules called get()/exists() on `targetPath`
      // so related-record changes (e.g. removing or adding a room membership doc) emit `leave`/`enter`.
      if (!filter?.replay && targetPath) {
        const depSubs = this.ctx.storage.sql
          .exec<{
            socket_id: string;
            sub_id: string;
            collection_path: string;
            collection_group: number;
            recursive: number;
            max_events_per_sec: number;
            filter_json: string;
            after_seq: number;
          }>(
            `SELECT s.socket_id, s.sub_id, s.collection_path, s.collection_group, s.recursive,
                    s.max_events_per_sec, s.filter_json, s.after_seq
             FROM _live_sub_deps d
             INNER JOIN _live_subscriptions s
               ON s.socket_id = d.socket_id AND s.sub_id = d.sub_id
             WHERE d.dep_path = ?`,
            targetPath,
          )
          .toArray();

        for (const depSub of depSubs) {
          if (filter?.onlySocketId && depSub.socket_id !== filter.onlySocketId) continue;
          if (filter?.onlySubId && depSub.sub_id !== filter.onlySubId) continue;
          if (seq <= depSub.after_seq) continue;

          const target = socketById.get(depSub.socket_id);
          if (!target) continue;
          const subAuth = resolveLiveSubAuth(target);
          if (!subAuth) continue;

          const parsed = JSON.parse(depSub.filter_json) as {
            where?: QueryWhere;
            orderBy?: OrderByClause[];
            limit?: number;
          };
          const query = { limit: clampQueryLimit(parsed.limit ?? 50), orderBy: parsed.orderBy };
          const newDeps = new Set<string>();
          const onRead = (depPath: string) => {
            newDeps.add(depPath);
          };

          const memberRows = this.ctx.storage.sql
            .exec<{ record_path: string }>(
              "SELECT record_path FROM _live_sub_members WHERE socket_id = ? AND sub_id = ?",
              depSub.socket_id,
              depSub.sub_id,
            )
            .toArray();
          const memberPaths = new Set(memberRows.map((r) => r.record_path));

          // 1) Check already-delivered records: emit `leave` for any that are no longer readable.
          for (const recPath of memberPaths) {
            if (recPath === targetPath) continue;
            const rec = this.getRecordSync(recPath);
            if (!rec) {
              this.setLiveSubMemberSync(depSub.socket_id, depSub.sub_id, recPath, false);
              continue;
            }
            const allowed = this.rulesForPath(rec.path).authorize({
              method: "list",
              path: rec.path,
              auth: subAuth,
              resource: rec,
              query,
              onRead,
            }).allowed;
            if (!allowed) {
              const delivered = await deliverLiveEvent({
                target,
                socketId: depSub.socket_id,
                subId: depSub.sub_id,
                maxEventsPerSec: depSub.max_events_per_sec,
                subAuth,
                seq,
                event: "leave",
                payloadRecord: rec,
                clientMutationId: change.clientMutationId,
              });
              if (delivered) {
                this.setLiveSubMemberSync(depSub.socket_id, depSub.sub_id, recPath, false);
                memberPaths.delete(recPath);
              }
            }
          }

          // 2) Check scope records not yet delivered: emit `enter` for any that just became readable.
          const candidates = this.listCandidateRecordsForSubSync(depSub);
          let enteredCount = 0;
          for (const rec of candidates) {
            if (rec.path === targetPath || memberPaths.has(rec.path)) continue;
            if (!matchesWhere(rec, parsed.where)) continue;
            const allowed = this.rulesForPath(rec.path).authorize({
              method: "list",
              path: rec.path,
              auth: subAuth,
              resource: rec,
              query,
              onRead,
            }).allowed;
            if (!allowed) continue;
            if (memberPaths.size + enteredCount >= query.limit) break;
            const delivered = await deliverLiveEvent({
              target,
              socketId: depSub.socket_id,
              subId: depSub.sub_id,
              maxEventsPerSec: depSub.max_events_per_sec,
              subAuth,
              seq,
              event: "enter",
              payloadRecord: rec,
              clientMutationId: change.clientMutationId,
            });
            if (delivered) {
              this.setLiveSubMemberSync(depSub.socket_id, depSub.sub_id, rec.path, true);
              memberPaths.add(rec.path);
              enteredCount += 1;
            }
          }

          if (newDeps.size > 0) {
            this.recordLiveSubDepsSync(depSub.socket_id, depSub.sub_id, newDeps);
          }
        }
      }
    }

    // Emit one consolidated overflow frame per overflowed subscription for this dispatch wave
    for (const [rateKey, ov] of batchOverflow.entries()) {
      const rate = this.subRateState.get(rateKey);
      if (rate) {
        rate.reportedSkipped += ov.skippedInBatch;
      }
      const overflowFrame: LiveQueryServerFrame = {
        op: "overflow",
        subId: ov.subId,
        seq: ov.lastSeq,
        skipped: ov.skippedInBatch,
        reason: "rate_limit",
        code: "SUBSCRIPTION_OVERFLOW",
        message: `Skipped ${ov.skippedInBatch} update(s) because subscription exceeded ${ov.maxPerSec} events/s. Re-subscribe with includeInitial: true to resync.`,
        resyncRequired: true,
      };
      const pending = this.pendingSnapshots.get(rateKey);
      if (pending) pending.frames.push(overflowFrame);
      else this.sendWsFrame(ov.ws, overflowFrame);
    }
    return batchOverflow.size > 0;
  }

  private async notifyLongPollWaiters(changes: readonly LiveQueryChange[]): Promise<void> {
    if (this.longPollWaiters.size === 0) return;
    const waiters = [...this.longPollWaiters];
    const dbMeta = this.getMetaSync();
    const databaseId = dbMeta?.databaseId ?? "";
    const memberLookups = new Map<string, { orgId: string; uid: string }>();
    for (const waiter of waiters) {
      if (waiter.resolved) continue;
      if (waiter.auth.principalType !== "service" && waiter.auth.uid && !memberLookups.has(waiter.auth.uid)) {
        memberLookups.set(waiter.auth.uid, { orgId: waiter.auth.orgId, uid: waiter.auth.uid });
      }
    }
    const memberByUid = new Map<string, MemberContext | null>();
    if (memberLookups.size > 0) {
      await Promise.all(
        [...memberLookups.values()].map(async ({ orgId, uid }) => {
          const member = await this.env.MEMBER_DO.getByName(
            doNames.member(orgId, uid),
          ).getMemberContext();
          memberByUid.set(uid, member);
        }),
      );
    }
    const nowMs = Date.now();

    for (const change of changes) {
      const { collectionPath, collectionName, seq, before, after } = change;
      const targetPath = after?.path ?? before?.path ?? "";

      for (const waiter of waiters) {
        if (waiter.resolved) continue;
        if (seq <= waiter.afterSeq) continue;

        if (this.isAuthExpired(waiter.auth, nowMs)) {
          waiter.resolve("timeout");
          continue;
        }
        const refreshed = this.applyFreshMember(
          waiter.auth,
          waiter.auth.uid ? (memberByUid.get(waiter.auth.uid) ?? null) : null,
          databaseId,
        );
        if (!refreshed.ok) {
          waiter.resolve("timeout");
          continue;
        }
        const liveWaiterAuth = this.hydrateAuth(refreshed.auth);
        waiter.auth = liveWaiterAuth;

        const matchesScope = waiter.recursive
          ? matchesSubtreePrefix(waiter.collection, targetPath)
          : waiter.collectionGroup
            ? collectionName === waiter.collection
            : collectionPath === waiter.collection;
        if (!matchesScope) continue;

        const matchedBefore = before !== null && matchesWhere(before, waiter.where);
        const matchedAfter = after !== null && matchesWhere(after, waiter.where);
        if (!matchedBefore && !matchedAfter) continue;

        const ruleQuery = { limit: clampQueryLimit(waiter.limit), orderBy: waiter.orderBy };
        const readable = (rec: RecordEnvelope) =>
          this.rulesForPath(rec.path).authorize({
            method: "list",
            path: rec.path,
            auth: waiter.auth,
            resource: rec,
            query: ruleQuery,
          }).allowed;
        const inBefore = matchedBefore && readable(before!);
        const inAfter = matchedAfter && readable(after!);
        const event = classifyMembershipChange(before, after, inBefore, inAfter);
        if (!event) continue;

        waiter.lastSeq = Math.max(waiter.lastSeq, seq);
        if (waiter.eventsFilter && !waiter.eventsFilter.has(event)) continue;

        const record = await this.expandRecordAssets(inAfter ? after! : before!, waiter.auth);
        if (waiter.resolved) continue;

        this.chargeUsageSync(waiter.auth, "rt.event", 1);
        waiter.events.push({
          seq,
          event,
          record,
          ...(event === "update" ? { previous: before! } : {}),
        });

        if (waiter.returnOnFirst) {
          waiter.resolve("event");
        } else if (waiter.events.length >= waiter.remainingMaxEvents) {
          waiter.resolve("max_events");
        }
      }
    }
  }

  /* ----------------------------- Unified DO Alarm Multiplexer ----------------------------- */

  private scheduleTaskSync(kind: string, runAt: number): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO _scheduled_tasks (id, kind, run_at) VALUES (?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET run_at = MIN(run_at, excluded.run_at)`,
      kind,
      kind,
      runAt,
    );
    const next = this.ctx.storage.sql
      .exec<{ min_run: number | null }>("SELECT MIN(run_at) as min_run FROM _scheduled_tasks")
      .toArray()[0]?.min_run;
    if (next !== null && next !== undefined) {
      void this.ctx.storage.setAlarm(next);
    }
  }

  override async alarm(): Promise<void> {
    const now = Date.now();
    const due = this.ctx.storage.sql
      .exec<{ id: string; kind: string }>(
        "SELECT id, kind FROM _scheduled_tasks WHERE run_at <= ?",
        now,
      )
      .toArray();

    for (const task of due) {
      this.ctx.storage.sql.exec("DELETE FROM _scheduled_tasks WHERE id = ?", task.id);
      if (task.kind === "usage_flush") {
        await this.flushUsageOutbox();
      } else if (task.kind === "idempotency_gc") {
        this.ctx.storage.sql.exec("DELETE FROM _idempotency WHERE expires_at <= ?", now);
      } else if (task.kind === "asset_gc") {
        await this.runAssetGc(now);
      }
    }

    const next = this.ctx.storage.sql
      .exec<{ min_run: number | null }>("SELECT MIN(run_at) as min_run FROM _scheduled_tasks")
      .toArray()[0]?.min_run;
    if (next !== null && next !== undefined) {
      await this.ctx.storage.setAlarm(next);
    }
  }

  async runAssetGc(now = Date.now()): Promise<{ deletedAssets: number }> {
    const expired = this.ctx.storage.sql
      .exec<{ id: string; object_key: string }>(
        `SELECT id, object_key FROM _assets
         WHERE (status IN ('staging', 'staged_verified') AND expires_at IS NOT NULL AND expires_at <= ?)
            OR (status = 'orphan' AND orphan_since IS NOT NULL AND orphan_since <= ?)`,
        now,
        now - ASSET_ORPHAN_GRACE_MS,
      )
      .toArray();

    if (expired.length === 0) return { deletedAssets: 0 };

    await this.env.ASSETS_BUCKET.delete(expired.map((a) => a.object_key));
    this.ctx.storage.transactionSync(() => {
      for (const a of expired) {
        this.ctx.storage.sql.exec("DELETE FROM _assets WHERE id = ?", a.id);
      }
    });
    return { deletedAssets: expired.length };
  }
}

preserveFlamingoErrors(DatabaseDO, (db, method, args, err) => DatabaseDO.logFailedCall(db, method, args, err));

function inferContentType(route: string): string {
  const lower = route.toLowerCase();
  if (lower.endsWith(".html") || lower === "/") return "text/html; charset=utf-8";
  if (lower.endsWith(".js") || lower.endsWith(".mjs")) return "application/javascript; charset=utf-8";
  if (lower.endsWith(".css")) return "text/css; charset=utf-8";
  if (lower.endsWith(".json")) return "application/json; charset=utf-8";
  if (lower.endsWith(".svg")) return "image/svg+xml";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".txt") || lower.endsWith(".md")) return "text/plain; charset=utf-8";
  return "application/octet-stream";
}

/**
 * `[low, high)` bounds of every path strictly under `prefix` (`a/b` → `["a/b/", "a/b0"]`, since
 * `0` follows `/`): a literal, case-sensitive prefix match that can use the path index.
 */
function subtreeRange(prefix: string): [string, string] {
  return [`${prefix}/`, `${prefix}0`];
}

function computeInitials(name: string): string {
  const cleaned = name.trim();
  if (!cleaned) return "?";
  const parts = cleaned.split(/[\s._-]+/).filter(Boolean);
  if (parts.length >= 2) {
    return (parts[0]![0]! + parts[parts.length - 1]![0]!).toUpperCase();
  }
  return cleaned.slice(0, 2).toUpperCase();
}

function clampQueryLimit(limit: number | undefined): number {
  return Math.min(Math.max(limit ?? DEFAULT_QUERY_LIMIT, 1), MAX_QUERY_LIMIT);
}

/** Ensure hosted page responses are never cached by shared/public caches. */
function sanitizePrivateCacheControl(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) return "private, no-store";
  const directives = raw
    .split(",")
    .map((part) => part.trim())
    .filter((part) => {
      if (!part) return false;
      const lower = part.toLowerCase();
      return lower !== "public" && !lower.startsWith("s-maxage");
    });
  if (!directives.some((d) => d.toLowerCase() === "private" || d.toLowerCase() === "no-store")) {
    directives.unshift("private");
  }
  return directives.join(", ");
}

/** Stored form of a rules bundle: canonical source text plus index settings. */
function serializeRulesBundle(bundle: PreparedRulesBundle): string {
  return JSON.stringify({
    rules: bundle.source,
    indexes: bundle.indexes,
    unindexedFields: bundle.unindexedFields,
    fullTextFields: bundle.fullTextFields,
    vectorFields: bundle.vectorFields,
  });
}

function formatDiagnostic(d: { message: string; line?: number; column?: number }): string {
  return d.line ? `${d.message} (line ${d.line}, column ${d.column})` : d.message;
}

function resolveCallerDisplayName(auth: AuthContext): string | null {
  if (auth.principalType === "agent") {
    const agentName =
      auth.agent?.name ??
      auth.actorAgent?.name ??
      (typeof auth.claims.agent_name === "string" ? auth.claims.agent_name : null);
    if (agentName && agentName.trim()) return agentName.trim();
  }
  const claimName =
    (typeof auth.claims.name === "string" && auth.claims.name.trim()) ||
    (typeof auth.claims.preferred_username === "string" && auth.claims.preferred_username.trim()) ||
    (typeof auth.claims.email === "string" && auth.claims.email.trim()) ||
    null;
  if (claimName) return claimName;
  if (auth.actorAgent?.name) return auth.actorAgent.name;
  return auth.uid;
}
/** Deterministic 64-bit FNV-1a hex fingerprint for synchronous site-revision tracking. */
function fnv1aHex(input: string): string {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < input.length; i++) {
    hash ^= BigInt(input.charCodeAt(i));
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, "0");
}
