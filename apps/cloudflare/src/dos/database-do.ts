import { DurableObject } from "cloudflare:workers";
import {
  assertedBatchResult,
  AuditLogQuerySchema,
  BatchOperationSchema,
  createId,
  monotonicIdFactory,
  databaseCopyAuditDetails,
  DEFAULT_QUERY_LIMIT,
  doNames,
  extensionIdFromPath,
  FlamingoError,
  hasScope,
  isBatchAssertOperation,
  isExtensionPath,
  MAX_BATCH_ASSERTS,
  MAX_BATCH_OPS,
  MAX_DOCUMENT_BYTES,
  MAX_QUERY_LIMIT,
  MAX_QUERY_SCAN_BYTES,
  MAX_QUERY_SCAN_DOCUMENTS,
  parseCollectionPath,
  parseDocumentPath,
  isGenericAgentDisplayName,
  isReservedPath,
  RESERVED_APIS_COLLECTION,
  RESERVED_PAGES_COLLECTION,
  RESERVED_TOOLS_COLLECTION,
  parseToolDefinition,
  slugifyMentionHandle,
  TOOL_NAME_RE,
  toolInfo,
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
  type FullTextEncryptionReport,
  type FullTextFieldsEntry,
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
  MAX_PROXY_ASSET_BYTES,
  RESTORE_WINDOW_DAYS,
  RESTORE_WINDOW_MS,
  type StoredObjectRef,
  type PresenceViewer,
  type PageThemeMode,
  type QueryRequest,
  type ToolDefinition,
  type ToolInfo,
  type QueryWhere,
  type QueryResponse,
  type RulesDiagnostic,
  type ReadRecordAssetInput,
  type ReadRecordAssetResult,
  ReadRecordAssetInputSchema,
  type RecordEnvelope,
  type RecordsWatchEvent,
  type RecordsWatchRequest,
  type RecordsWatchResponse,
  type RecordsWatchStopReason,
  type RulesApplyResult,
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
  stripSandboxUrls,
  type UsageEvent,
  type UsageMetric,
} from "@flamingo/protocol";
import {
  applyAssetTextEdits,
  applyAtomicPatch,
  TOOL_CPU_LIMITS_MS,
  toolCallerOf,
  type ToolPlan,
  type ToolRunRecord,
  collectSecretRefs,
  getAtFieldPath,
  planSecretWrites,
  setAtFieldPath,
  mapDbRefs,
  buildAssetFieldUpdatePatch,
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
  type IndexKeyHasher,
  type IndexLookup,
  planIndexLookup,
  type QueryScope,
  queryScopeOf,
  exceededScanLimit,
  scanLimitExceeded,
  type ScanSize,
  extractRefs,
  extractVectorValue,
  formatHtmlLintSummary,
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
  assertFullTextSearchable,
  fullTextEncryptionReport,
  markFullTextFieldsUnencrypted,
  indexedFieldsFor,
  vectorFieldsFor,
  verifySealedIdentity,
} from "@flamingo/core";
import type { Env } from "../env.ts";
import { assetStore } from "../asset-store.ts";
import { assertDatabaseGrant, resolveAuthContext } from "../auth.ts";
import { jsonError } from "../http.ts";
import { listOrgExtensions } from "../extensions.ts";
import { defineEntryPoints, setUpDurableObject } from "./entry-points.ts";
import { refreshTokens } from "../oauth-tokens.ts";
import { SECRET_COLUMN_MIGRATIONS, SECRET_TABLES_SQL, SecretStore, type SealedFieldSecret } from "./secret-store.ts";
import { DatabaseKeyring, KEY_TABLES_SQL, LEGACY_KEY_ID } from "./database-keyring.ts";
import { LegacySecrets } from "./legacy-secrets.ts";
import { IndexRebuild } from "./index-rebuild.ts";
import { DatabaseKeyMaterial, KEY_MATERIAL_COLUMN_MIGRATIONS } from "./database-key-material.ts";
import type { WrappedDataKey, WrappedDataKeys } from "./org-encryption.ts";
import { addMissingColumns } from "./sql-schema.ts";
import { WorkerLoaderToolRuntime } from "../tools/worker-loader-runtime.ts";
import { assertTemplateCopyable, readCopyPage } from "./database-copy.ts";
import { DatabaseLogStore, LOG_TABLES_SQL, type NewLogEntry } from "./database-logs.ts";
import { DataCodec, type ColumnCodec } from "./data-codec.ts";
import { DataEncryption, type CheckpointEncryption } from "./data-encryption.ts";
import {
  DatabaseObjects,
  OBJECT_COLUMN_MIGRATIONS,
  OBJECT_TABLES_SQL,
  type AssetObjectRow,
  type NewObject,
} from "./database-objects.ts";
import { contentCacheControl } from "../content-cache.ts";
import { notAwaitingUploadError, uploadTargetMovedError, type AssetTarget } from "../asset-urls.ts";
import { UPLOAD_TABLES_SQL, type UploadTarget } from "./asset-uploads.ts";
import { RECORD_TABLES_SQL, RecordStore, type PlainRecordRow, type StoredRecord } from "./record-store.ts";
import { CHANGE_LOG_TABLES_SQL, ChangeLog } from "./change-log.ts";
import { CHECKPOINT_PARTS_TABLE_SQL, CheckpointParts } from "./checkpoint-parts.ts";
import { SCHEDULED_TASK_COLUMN_MIGRATIONS, SCHEDULED_TASKS_SQL, ScheduledTasks } from "./scheduled-tasks.ts";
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

/** Audit entries written in the same millisecond keep their order. */
const createAuditId = monotonicIdFactory("audit");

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

/** Built-in collections only owners and developers write or delete (what each holds, for messages). */
const DEVELOPER_MANAGED_COLLECTIONS: ReadonlyMap<string, string> = new Map([
  [RESERVED_APIS_COLLECTION, "outside APIs"],
  [RESERVED_TOOLS_COLLECTION, "tools"],
]);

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
  ["_checkpoints", "encryption_state", "TEXT"],
];

/** A query's authorized page, before asset expansion. */
interface QueryPage {
  pageSlice: RecordEnvelope[];
  nextCursor: string | null;
  rulesChecked: number;
  rowsScanned: number;
  bytesScanned: number;
  indexUsed: string;
}

/** What a checkpoint stores (one value, sealed like all content). */
interface CheckpointSnapshot {
  /** Plaintext bodies, whatever form they were stored in. */
  records: PlainRecordRow[];
  refs: Array<Record<string, SqlStorageValue>>;
  rules: Array<Record<string, SqlStorageValue>>;
  dbRoles: Array<Record<string, SqlStorageValue>>;
  /** Absent in checkpoints taken before `$secret` fields existed. */
  secrets?: Array<Record<string, SqlStorageValue>>;
  apiConnections?: Array<Record<string, SqlStorageValue>>;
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
  /** Revalidated on every use, or not stored where the page asks (see `contentCacheControl`). */
  cacheControl: string;
  /** Changes whenever the page's content can (a hash of its document's data). */
  etag: string;
  hideChrome?: boolean;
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
    /** Whether the organization's own KMS key wraps the database's data key (not Flamingo's platform key). */
    customerManagedKey: boolean;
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
/**
 * How long an orphaned file (no record references it any longer) keeps its row and object before
 * asset GC removes them: the whole restore window, so rolling back to any checkpoint that can still
 * be restored, from when a record referenced the file, brings back a file that is still there.
 */
const ASSET_ORPHAN_RETENTION_MS = RESTORE_WINDOW_MS;
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
/** Files asset GC claims per run at most (a full batch runs it again at once). */
const ASSET_GC_BATCH = 500;
/** Set once `_assets.sha256` holds only hashes Flamingo computed (`forgetDeclaredHashesSync`). */
const ASSET_HASHES_COMPUTED_META = "asset_sha256_computed_only";
/** `"1"` once every full-text entry of the database's rules is marked `unencrypted: true` (see `upgradeStorageSync`). */
const FULL_TEXT_MARKERS_META = "fulltext_markers";
/** What Flamingo changed in the rules' full-text entries when it made them explicit (JSON {@link FullTextUpgrade}), until rules are next applied. */
const FULL_TEXT_UPGRADE_META = "fulltext_upgrade";

/** Full-text entries Flamingo marked `unencrypted: true`, or removed as inactive, in a database's stored rules. */
type FullTextUpgrade = { marked?: FullTextFieldsEntry[]; removed?: FullTextFieldsEntry[] };

/** What the full-text index holds for a bundle's settings, comparable across bundles (every entry is marked). */
function fullTextIndexSettings(bundle: PreparedRulesBundle): Array<{ match: string; fields: string[] }> {
  return bundle.fullTextFields.map(({ match, fields }) => ({ match, fields }));
}
const USAGE_FLUSH_INTERVAL_MS = 60_000;
/** Usage events sent to the organization per flush (a full flush continues at once). */
const USAGE_FLUSH_BATCH = 500;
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
/** What a rollback did; `restart`: a restore is armed, and happens when the object restarts. */
export interface RollbackResult {
  restored: true;
  checkpointId: string;
  bookmark: string;
  label: string | null;
  restart: boolean;
}

/** The kinds of scheduled task (what each does: `DatabaseDO.TASK_KINDS`). */
type TaskKind = "usage_flush" | "idempotency_gc" | "asset_gc" | "reindex" | "encrypt_data" | "reseal_secrets";

/**
 * Entries that run without the database's data keys (they read and write nothing encrypted), so
 * moving keys between providers, deleting a database and copy bookkeeping keep working while the
 * organization's key provider refuses or cannot be reached. `initialize` creates the first key
 * itself, and a retry of it answers without any key.
 */
const KEYLESS_ENTRIES = [
  "initialize",
  "purgeAllData",
  "listWrappedKeys",
  "replaceWrappedKey",
  "usesCustomerKey",
  "importState",
  "cancelImport",
];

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
 * Hosts schemaless nested documents, opt-in equality indexing, Security Rules, opt-in FTS5 full-text &
 * Float32 vector indexing, database-scoped roles, first-class AgentSessions (0..N humans),
 * R2 Assets, `flamingo:pages` static site hosting, hibernating LiveQuery WebSockets,
 * PITR bookmarks, and synchronous operation accounting with OrgDO quota leasing.
 */
export class DatabaseDO extends DurableObject<Env> {
  private cachedRules: { version: number; bundle: PreparedRulesBundle } | null = null;
  private cachedExtensionRules = new Map<string, { sha256: string; compiled: CompiledRules }>();
  private orgExtensionsCache: { loadedAt: number; records: InstalledExtensionRecord[] } | null = null;
  private ftsAvailable = true;
  /** The database's data keys (wrapped by its organization's key provider). */
  private readonly keyring: DatabaseKeyring;
  private readonly keyMaterial: DatabaseKeyMaterial;
  private readonly secretStore: SecretStore;
  /** Re-sealing values written before data keys existed under the current data key. */
  private readonly legacySecrets: LegacySecrets;
  /** Moving a database that stored plaintext to encrypted storage, and guarding rollbacks across that move. */
  private readonly dataEncryption: DataEncryption;
  /** Its objects in asset storage (files, page files, site preview): names, keys, deletion, re-encryption. */
  private readonly objects: DatabaseObjects;
  /** Encodes every column holding document content or user-supplied text. */
  private readonly codec: DataCodec;
  private readonly records: RecordStore;
  /** Whether the index entries can be used, and rebuilding them in batches when they cannot. */
  private readonly indexes: IndexRebuild;
  private readonly changeLog: ChangeLog;
  /** Background work (usage flushes, garbage collection, index rebuilds, re-encryption) run from the alarm. */
  private readonly tasks: ScheduledTasks;
  private readonly checkpointParts: CheckpointParts;
  private readonly columns: {
    idempotencyRequest: ColumnCodec;
    idempotencyResponse: ColumnCodec;
    sessionMetadata: ColumnCodec;
    subscriptionQueryHash: ColumnCodec;
    subscriptionFilter: ColumnCodec;
    socketAuth: ColumnCodec;
    assetFilename: ColumnCodec;
    checkpointLabel: ColumnCodec;
    checkpointSnapshot: ColumnCodec;
    secretRequestLabel: ColumnCodec;
    audit: Record<"resource_name" | "actor_name" | "agent_name" | "actor_json" | "details_json", ColumnCodec>;
  };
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
  /**
   * A point-in-time restore is being set, or is set, for this object's next session: the `_keys`
   * this session holds are about to be replaced, so it does not hand them out for a rewrap (which
   * would find them current, and be done). Set before the rollback queues its rewrap and cleared
   * only if the restore fails to arm; the next session (restored) starts without it. Memory is
   * enough: if the object restarts before the restore is armed, nothing is restored.
   */
  private restorePending = false;
  /**
   * A point-in-time restore is armed for this object's next session: this session's storage is
   * about to be replaced, so its next entry restarts the object (`ctx.abort()`) instead of serving
   * anything (a write would be discarded by the restore).
   */
  private restoreArmed = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.tasks = new ScheduledTasks({
      sql: ctx.storage.sql,
      setAlarm: (at) => ctx.storage.setAlarm(at),
      deleteAlarm: () => ctx.storage.deleteAlarm(),
      run: (kind, now) => this.runTask(kind, now),
      onFailed: (kind, err) => this.onTaskFailed(kind, err),
    });
    this.keyring = new DatabaseKeyring({
      sql: ctx.storage.sql,
      transactionSync: (fn) => ctx.storage.transactionSync(fn),
      org: (scope) => this.env.ORG_DO.getByName(doNames.org(scope.orgId)),
      scope: () => this.getMetaOrThrow(),
      masterSecret: env.SECRETS_KEY,
    });
    const meta = {
      get: (key: string) => this.getMetaValue(key),
      set: (key: string, value: string) => this.setMetaValue(key, value),
      delete: (key: string) => void ctx.storage.sql.exec("DELETE FROM _meta WHERE k = ?", key),
    };
    this.keyMaterial = new DatabaseKeyMaterial({
      sql: ctx.storage.sql,
      transactionSync: (fn) => ctx.storage.transactionSync(fn),
      keyring: this.keyring,
      meta,
    });
    this.legacySecrets = new LegacySecrets({
      sql: ctx.storage.sql,
      transactionSync: (fn) => ctx.storage.transactionSync(fn),
      keyring: this.keyring,
      meta,
    });
    this.dataEncryption = new DataEncryption({
      sql: ctx.storage.sql,
      transactionSync: (fn) => ctx.storage.transactionSync(fn),
      meta,
      codec: () => this.codec,
      onUpgradedSync: () => this.onDataEncryptionUpgradedSync(),
      objects: () => this.objects,
    });
    this.objects = new DatabaseObjects({
      env,
      store: assetStore(env),
      sql: ctx.storage.sql,
      transactionSync: (fn) => ctx.storage.transactionSync(fn),
      meta,
      keyring: this.keyring,
      scope: () => this.getMetaOrThrow(),
      scheduleDeletesSync: (at) => this.scheduleTaskSync("asset_gc", at),
      org: (orgId) => this.env.ORG_DO.getByName(doNames.org(orgId)),
      hasSite: () =>
        ctx.storage.sql.exec("SELECT 1 FROM _records WHERE collection_path = ? LIMIT 1", RESERVED_PAGES_COLLECTION).toArray().length > 0,
    });
    this.codec = new DataCodec(this.keyring);
    this.records = new RecordStore(ctx.storage.sql, this.codec);
    this.indexes = new IndexRebuild({
      meta,
      transactionSync: (fn) => ctx.storage.transactionSync(fn),
      records: this.records,
      expectedFormat: () => this.expectedIndexFormatSync(),
      expectedFullText: () => this.expectedFullTextSync(),
      reindexRecordSync: (stored) => this.reindexRecordSync(stored),
      deleteEntriesSync: () => this.deleteIndexEntriesSync(),
    });
    this.changeLog = new ChangeLog(ctx.storage.sql, this.codec);
    const column = (table: string, name: string) => this.codec.column(table, name);
    this.columns = {
      idempotencyRequest: column("_idempotency", "request_hash"),
      idempotencyResponse: column("_idempotency", "response_json"),
      sessionMetadata: column("_sessions", "metadata_json"),
      subscriptionQueryHash: column("_live_subscriptions", "query_hash"),
      subscriptionFilter: column("_live_subscriptions", "filter_json"),
      socketAuth: column("_live_sockets", "auth_json"),
      assetFilename: column("_assets", "filename"),
      checkpointLabel: column("_checkpoints", "label"),
      checkpointSnapshot: column("_checkpoints", "snapshot_json"),
      secretRequestLabel: column("_secret_requests", "label"),
      audit: {
        resource_name: column("_audit_log", "resource_name"),
        actor_name: column("_audit_log", "actor_name"),
        agent_name: column("_audit_log", "agent_name"),
        actor_json: column("_audit_log", "actor_json"),
        details_json: column("_audit_log", "details_json"),
      },
    };
    this.checkpointParts = new CheckpointParts(ctx.storage.sql, column("_checkpoint_parts", "data"));
    this.secretStore = new SecretStore(ctx.storage.sql, this.keyring);
    this.logs = new DatabaseLogStore(ctx.storage.sql, this.codec);
    this.pageApis = new PageApiStore(ctx.storage.sql, this.secretStore, this.keyring, () =>
      this.records
        .whereSync("collection_path = ?", [RESERVED_APIS_COLLECTION], { orderBy: "path" })
        .map((record) => this.hydrateLiveParticipants(record)),
    );
    setUpDurableObject(ctx, async () => {
      this.ctx.storage.sql.exec(KEY_TABLES_SQL);
      this.ctx.storage.sql.exec(SECRET_TABLES_SQL);
      this.ctx.storage.sql.exec(PAGE_API_TABLES_SQL);
      this.ctx.storage.sql.exec(LOG_TABLES_SQL);
      this.ctx.storage.sql.exec(RECORD_TABLES_SQL);
      this.ctx.storage.sql.exec(CHANGE_LOG_TABLES_SQL);
      this.ctx.storage.sql.exec(CHECKPOINT_PARTS_TABLE_SQL);
      addMissingColumns(this.ctx.storage.sql, PAGE_API_COLUMN_MIGRATIONS);
      addMissingColumns(this.ctx.storage.sql, SECRET_COLUMN_MIGRATIONS);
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
          object_key_id TEXT,
          uploaded_at INTEGER,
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
          private_key_sealed TEXT,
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
          -- The snapshot, in checkpoints taken before snapshots were stored in parts (_checkpoint_parts).
          snapshot_json TEXT,
          created_at TEXT NOT NULL,
          -- The database's encryption at the checkpoint's bookmark (CheckpointEncryption; NULL: not recorded).
          encryption_state TEXT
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

      `);
      this.ctx.storage.sql.exec(SCHEDULED_TASKS_SQL);
      addMissingColumns(this.ctx.storage.sql, SCHEDULED_TASK_COLUMN_MIGRATIONS);
      addMissingColumns(this.ctx.storage.sql, COLUMN_MIGRATIONS);
      addMissingColumns(this.ctx.storage.sql, KEY_MATERIAL_COLUMN_MIGRATIONS);
      addMissingColumns(this.ctx.storage.sql, OBJECT_COLUMN_MIGRATIONS);
      this.forgetDeclaredHashesSync();
      this.ctx.storage.sql.exec(OBJECT_TABLES_SQL);
      this.ctx.storage.sql.exec(UPLOAD_TABLES_SQL);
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

      // A database created before every database encrypted its data starts now (and its rules'
      // full-text entries are made explicit about what they store unencrypted).
      this.upgradeStorageSync();
      // Values sealed before data keys existed move under the current data key, from the alarm.
      this.scheduleLegacyResealSync();
      // Scheduled work survives a restart (or a restore to a point in time): make sure it runs.
      await this.tasks.resume();
    });
  }

  /* ----------------------------- Metadata & Initialization ----------------------------- */

  /**
   * `_assets.sha256` holds only hashes Flamingo computed from the bytes (see `ExpandedAsset.sha256`).
   * Earlier versions also stored the hash an upload intent declared, unchecked, and de-duplicated
   * intents on it (through `idx_assets_sha`); no row tells such a value apart from a computed one,
   * so every stored hash is forgotten once (a computed one is computed again with the file's next
   * version). Schema setup: runs in the constructor.
   */
  private forgetDeclaredHashesSync(): void {
    if (this.getMetaValue(ASSET_HASHES_COMPUTED_META) !== null) return;
    this.ctx.storage.sql.exec("DROP INDEX IF EXISTS idx_assets_sha");
    this.ctx.storage.sql.exec("UPDATE _assets SET sha256 = NULL WHERE sha256 IS NOT NULL");
    this.setMetaValue(ASSET_HASHES_COMPUTED_META, "1");
  }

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
   * When a server-verified `roleSimulation` is active (previewing/testing as another role),
   * preserve its simulated roles instead of overwriting them with the real caller's `_db_roles`.
   */
  private hydrateAuth(auth: AuthContext): AuthContext {
    if (auth.roleSimulation) {
      const simulated = { ...auth, dbRoles: [...auth.roleSimulation.roles] };
      return { ...simulated, session: this.currentSessionSync(simulated) };
    }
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
    // A retry (the database exists): nothing to create, so no call to the key provider either.
    if (this.getMetaValue("org_id")) return { initialized: true, databaseId: input.databaseId };
    const now = new Date().toISOString();
    // Creates the database's data key with its organization's provider (external I/O: before the transaction).
    const identityKeys = await this.keyMaterial.generate({ orgId: input.orgId, databaseId: input.databaseId });
    const created = this.ctx.storage.transactionSync(() => {
      // A concurrent call initialized it meanwhile.
      if (this.getMetaValue("org_id")) return false;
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
      // A new database encrypts from its first value; its rules have no full-text entries to upgrade.
      this.dataEncryption.markNewSync();
      this.setMetaValue(FULL_TEXT_MARKERS_META, "1");
      this.indexes.markCurrentSync();
      if (input.importToken) this.setMetaValue("import_token", input.importToken);
      for (const [key, value] of identityKeys) this.setMetaValue(key, value);
      // A new database has nothing sealed the way values were before data keys existed.
      this.legacySecrets.markDoneSync();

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
      return true;
    });

    // Request initial quota lease from OrgDO via Workers RPC (a database without one leases on first use).
    if (created) await this.refreshQuotaLease(input.orgId, input.databaseId, DEFAULT_LEASE_OPS);
    return { initialized: true, databaseId: input.databaseId };
  }

  /**
   * Delete everything the database holds (it is being deleted), its objects included. Its
   * checkpoints go with it, so no rollback can bring back a record naming an object deleted here.
   * Answers with the operations still leased to it (`returnedOps`, for the period ending
   * `quotaResetsAt`), which the organization takes back.
   */
  async purgeAllData(): Promise<{ purged: true; returnedOps: number; quotaResetsAt: string | null }> {
    const returnedOps = Math.max(0, Math.floor(Number(this.getMetaValue("quota_ops_remaining") ?? "0") || 0));
    const quotaResetsAt = this.getMetaValue("quota_resets_at");
    const keys = [
      ...this.ctx.storage.sql
        .exec<{ object_key: string }>("SELECT object_key FROM _assets")
        .toArray()
        .map((r) => r.object_key),
      ...this.objects.queuedDeletesSync(),
      // Aborted uploads still to clean up (their files' rows are gone).
      ...this.objects.uploads.objectKeysSync(),
    ];
    await this.objects.uploads.abortAll();
    for (let i = 0; i < keys.length; i += 1000) await this.objects.store.delete(keys.slice(i, i + 1000));
    this.objects.uploads.clearSync();
    this.ctx.storage.sql.exec(`
      DELETE FROM _records;
      DELETE FROM _object_deletes;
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
      DELETE FROM _checkpoint_parts;
      DELETE FROM _audit_log;
      DELETE FROM _meta;
    `);
    this.keyring.purgeSync();
    if (this.ftsAvailable) {
      this.ctx.storage.sql.exec("DELETE FROM _fts_entries");
    }
    // Its scheduled tasks have nothing left to work on (and would fail: the database's metadata is gone).
    await this.tasks.clear();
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
      isDatabaseDeveloper(hydrated) ||
      (!hydrated.roleSimulation && !hydrated.enforceRules && Boolean(meta.ownerId) && hydrated.uid === meta.ownerId);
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
      isDatabaseDeveloper(hydrated) ||
      (!hydrated.roleSimulation && !hydrated.enforceRules && Boolean(meta.ownerId) && hydrated.uid === meta.ownerId);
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
      }>("SELECT * FROM _usage_outbox LIMIT ?", USAGE_FLUSH_BATCH)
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
      indexedFields: bundle.indexedFields,
      fullTextFields: bundle.fullTextFields,
      vectorFields: bundle.vectorFields,
      ...this.fullTextEncryptionOf(bundle, true),
    };
  }

  /**
   * What `bundle` stores unencrypted for search; for the rules in force (`stored`), also the
   * entries Flamingo marked when the database started encrypting, until the rules are next applied.
   */
  private fullTextEncryptionOf(bundle: PreparedRulesBundle, stored = false): { fullTextEncryption?: FullTextEncryptionReport } {
    const report = fullTextEncryptionReport(bundle.fullTextFields, stored ? this.fullTextUpgradeSync() : {});
    return report ? { fullTextEncryption: report } : {};
  }

  /** What Flamingo changed in the full-text entries of the rules in force (see {@link upgradeStorageSync}). */
  private fullTextUpgradeSync(): FullTextUpgrade {
    const raw = this.getMetaValue(FULL_TEXT_UPGRADE_META);
    return raw ? (JSON.parse(raw) as FullTextUpgrade) : {};
  }

  /** Only owners and developers remove outside APIs and tools (other built-in documents follow Security Rules). */
  private assertReservedDeleteAllowed(hydrated: AuthContext, collectionPath: string): void {
    const what = DEVELOPER_MANAGED_COLLECTIONS.get(collectionPath);
    if (what) this.assertDeveloper(hydrated, `remove ${what} (${collectionPath})`);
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
    const actor = this.actorFromAuth(this.hydrateAuth(auth));
    return this.logs.appendPageEntries(
      auth.uid ?? actor.id ?? "anonymous",
      parsed.data.map((entry) => {
        const cleanMsg = stripSandboxUrls(entry.message);
        const cleanStack = entry.stack ? stripSandboxUrls(entry.stack).slice(0, MAX_LOG_MESSAGE_LENGTH) : undefined;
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
    assertTemplateCopyable(this.records, meta.databaseId);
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
    const records = this.records.countSync();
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
    return readCopyPage(
      this.records,
      { sql: this.ctx.storage.sql, filenames: this.columns.assetFilename, objects: this.objects },
      cursor,
    );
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
    if (this.records.countSync() > 0) {
      throw new FlamingoError("INVALID_QUERY", "Only an empty database can be filled with a copy.");
    }
    // The source's rules. A source whose rules predate every database encrypting its data (one
    // not woken since) may still have full-text entries without `unencrypted: true`: they get it,
    // as the source's own do when it starts encrypting, and the copy's rules notice says so.
    const { bundle, marked } = markFullTextFieldsUnencrypted(manifest.bundle);
    await this.installRules(auth, this.prepareRulesOrThrow(bundle));
    if (marked.length > 0) this.setMetaValue(FULL_TEXT_UPGRADE_META, JSON.stringify({ marked } satisfies FullTextUpgrade));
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
        await this.copyAsset(asset);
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

  /**
   * Copy a source file into this database's storage and register it, unreferenced until written:
   * read with the source's key, written under this database's.
   */
  private async copyAsset(asset: DatabaseCopyAsset): Promise<void> {
    const source = await this.objects.store.get(asset.object);
    if (!source?.body) {
      throw new FlamingoError("NOT_FOUND", `File '${asset.id}' (${asset.filename}) is missing from storage.`);
    }
    const target = await this.objects.newAsset(asset.id);
    // Stream the object (files may be far larger than the Worker's memory).
    await this.objects.store.put(target.ref, source.body, { contentType: asset.mimeType, sizeBytes: source.sizeBytes });
    this.ctx.storage.transactionSync(() =>
      this.insertAssetSync({
        id: asset.id,
        object: target,
        status: "committed",
        filename: asset.filename,
        mimeType: asset.mimeType,
        sizeBytes: asset.sizeBytes,
        sha256: asset.sha256,
        expiresAt: null,
      }),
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
      return { valid: false, diagnostics: prepared.diagnostics, indexCount: 0, indexedFieldCount: 0 };
    }
    return {
      valid: true,
      diagnostics: [],
      indexCount: prepared.bundle.indexes.length,
      indexedFieldCount: prepared.bundle.indexedFields.length,
      ...this.fullTextEncryptionOf(prepared.bundle),
    };
  }

  async rulesApply(auth: AuthContext, bundle: unknown, opts?: { idempotencyKey?: string }): Promise<RulesApplyResult> {
    this.assertOrg(auth);
    this.assertDeveloper(auth, "modify database rules");
    return this.installRules(auth, this.prepareRulesOrThrow(bundle), opts);
  }

  private prepareRulesOrThrow(bundle: unknown): PreparedRulesBundle {
    const prepared = prepareRulesBundle(bundle);
    if (!prepared.ok) {
      throw new FlamingoError(
        "INVALID_RULES",
        `Rules failed to compile: ${prepared.diagnostics.map(formatDiagnostic).join("; ")}`,
        { details: { diagnostics: prepared.diagnostics } },
      );
    }
    return prepared.bundle;
  }

  /**
   * Make `prepared` the active rules, then start re-indexing for its field settings. The caller
   * has checked that `auth` is a developer of this database.
   */
  private async installRules(
    auth: AuthContext,
    prepared: PreparedRulesBundle,
    opts?: { idempotencyKey?: string },
  ): Promise<RulesApplyResult> {
    const serialized = serializeRulesBundle(prepared);
    const reqHash = opts?.idempotencyKey ? await sha256Hex(serialized) : null;
    const now = new Date().toISOString();

    const hydrated = this.hydrateAuth(auth);
    let result: { version: number };
    try {
      result = this.applyRulesBundleSync(
        hydrated,
        prepared,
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
    this.startIndexRebuildSync();
    return { ...result, ...this.fullTextEncryptionOf(prepared) };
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
      // The owner has now applied rules of their own: none of their markers are Flamingo's any longer.
      this.ctx.storage.sql.exec("DELETE FROM _meta WHERE k = ?", FULL_TEXT_UPGRADE_META);

      // New field settings change what may be indexed: no entry made under the old ones may
      // outlive this transaction (see IndexRebuild), and queries do not use the index until it is
      // rebuilt under the new ones.
      const indexSignature = (b: PreparedRulesBundle) => JSON.stringify([b.indexedFields, fullTextIndexSettings(b), b.vectorFields]);
      if (indexSignature(cur.bundle) !== indexSignature(next)) {
        this.indexes.resetSync();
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
            indexedFieldsCount: next.indexedFields.length,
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
        customerManagedKey: this.usesCustomerKeySync(),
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
        label: SqlStorageValue;
        created_at: string;
      }>(
        "SELECT checkpoint_id, bookmark, label, created_at FROM _checkpoints ORDER BY created_at DESC LIMIT 25",
      )
      .toArray()
      .map((c) => ({
        checkpointId: c.checkpoint_id,
        bookmark: c.bookmark,
        label: this.columns.checkpointLabel.decodeText(c.checkpoint_id, c.label),
        createdAt: c.created_at,
      }));

    const assets = this.ctx.storage.sql
      .exec<{
        id: string;
        filename: SqlStorageValue;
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
        filename: this.columns.assetFilename.decodeText(a.id, a.filename) ?? "",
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
    const privateKeySealed = await this.keyMaterial.sealSessionKey(id, keypair.privateKeyJwk);

    this.ctx.storage.sql.exec(
      `INSERT INTO _sessions (id, agent_id, participants_json, status, metadata_json, public_key_jwk, private_key_jwk, private_key_sealed, created_at, updated_at)
       VALUES (?, ?, ?, 'active', ?, ?, '', ?, ?, ?)`,
      id,
      input.agentId,
      JSON.stringify(participants),
      this.columns.sessionMetadata.encodeJson(id, metadata),
      JSON.stringify(keypair.publicKeyJwk),
      privateKeySealed,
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
      .exec<{ auth_json: SqlStorageValue }>("SELECT auth_json FROM _live_sockets WHERE socket_id = ?", att.socketId)
      .toArray()[0];
    if (!row) return null;
    const auth = this.columns.socketAuth.decodeJson<AuthContext>(att.socketId, row.auth_json);
    if (!auth || !isAuthenticatedOrgMember(auth) || auth.orgId !== att.orgId) return null;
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

  /**
   * Store a live socket's caller (sealed, like other content) and cache it: when the socket
   * connects, and when its caller changes (a fresh token, new roles or grants).
   */
  private storeSocketAuthSync(socketId: string, auth: AuthContext): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO _live_sockets (socket_id, auth_json, created_at) VALUES (?, ?, ?)
       ON CONFLICT(socket_id) DO UPDATE SET auth_json = excluded.auth_json`,
      socketId,
      this.columns.socketAuth.encodeJson(socketId, auth),
      Date.now(),
    );
    this.socketAuthCache.set(socketId, auth);
  }

  /** Which principal's MemberDO must be checked when refreshing live membership/grants. */
  private memberLookupUid(raw: AuthContext): string | null {
    if (raw.roleSimulation) {
      if (raw.roleSimulation.authorizedByPrincipalType === "service") return null;
      return raw.roleSimulation.authorizedByUid || null;
    }
    if (raw.principalType === "service" || !raw.uid) return null;
    return raw.uid;
  }

  /** Reconcile a socket's stored caller against its latest MemberDO roles and database grants. */
  private applyFreshMember(
    raw: AuthContext,
    freshMember: MemberContext | null,
    databaseId: string,
  ):
    | { ok: true; auth: AuthContext; changed: boolean }
    | { ok: false; error: FlamingoError } {
    if (raw.roleSimulation) {
      const actorUid = raw.roleSimulation.authorizedByUid;
      if (!actorUid) {
        return {
          ok: false,
          error: new FlamingoError("FORBIDDEN_SCOPE", "Invalid role simulation token."),
        };
      }
      const actorType = raw.roleSimulation.authorizedByPrincipalType ?? "user";
      if (actorType !== "service") {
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
              `Principal '${actorUid}' lacks access grant for database '${databaseId}'.`,
              { details: { databaseId } },
            ),
          };
        }
        const actorAuth: AuthContext = {
          orgId: raw.orgId,
          principalType: actorType,
          uid: actorUid,
          issuer: raw.issuer,
          member: {
            id: freshMember.id,
            roles: [...freshMember.roles],
            dbGrants: [...freshMember.dbGrants],
          },
          dbRoles: this.getPrincipalRolesSync(actorUid),
          agent: null,
          session: null,
          claims: {},
          scopes: raw.scopes,
        };
        if (!isDatabaseDeveloper(actorAuth)) {
          return {
            ok: false,
            error: new FlamingoError(
              "FORBIDDEN_SCOPE",
              "Role simulation requires the 'owner' or 'developer' role on this database.",
              { details: { databaseId, requiredRoles: ["owner", "developer"] } },
            ),
          };
        }
      }
      return { ok: true, auth: raw, changed: false };
    }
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
    const lookupUid = this.memberLookupUid(raw);
    if (lookupUid || raw.roleSimulation) {
      const freshMember = lookupUid
        ? await this.env.MEMBER_DO.getByName(doNames.member(raw.orgId, lookupUid)).getMemberContext()
        : null;
      const checked = this.applyFreshMember(raw, freshMember, databaseId);
      if (!checked.ok) throw checked.error;
      if (checked.changed) {
        this.storeSocketAuthSync(att.socketId, checked.auth);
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
        metadata_json: SqlStorageValue;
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
      metadata: this.columns.sessionMetadata.decodeJson<Record<string, unknown>>(row.id, row.metadata_json) ?? {},
      publicKeyJwk: JSON.parse(row.public_key_jwk) as Record<string, unknown>,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  /* ----------------------------- Cryptographic `$identity` Sealing & Verification ----------------------------- */

  private resolveIdentityPublicKeySync(keyId: string): JsonWebKey | null {
    const meta = this.getMetaOrThrow();
    if (keyId === meta.databaseId) {
      return this.keyMaterial.signingPublicKeySync();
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
    const { sealKeyJwk, dbPrivJwk } = await this.keyMaterial.identityKeys();

    if (auth.session) {
      const sesRow = this.ctx.storage.sql
        .exec<{
          id: string;
          agent_id: string;
          participants_json: string;
          status: string;
          private_key_jwk: string;
          private_key_sealed: string | null;
        }>(
          "SELECT id, agent_id, participants_json, status, private_key_jwk, private_key_sealed FROM _sessions WHERE id = ?",
          auth.session.id,
        )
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
        ...(auth.roleSimulation ? { simulatedBy: auth.roleSimulation.authorizedByUid } : {}),
        participants: JSON.parse(sesRow.participants_json) as string[],
        keyId: sesRow.id,
        signingPrivateKeyJwk: await this.keyMaterial.sessionPrivateKey(sesRow.id, sesRow),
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
      ...(auth.roleSimulation ? { simulatedBy: auth.roleSimulation.authorizedByUid } : {}),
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
    const { sealKeyJwk } = await this.keyMaterial.identityKeys();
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

  /* ----------------------------- Assets (objects in asset storage) ----------------------------- */

  /** Register a file's row (inside a transaction), recording the data key its object is stored under. */
  private insertAssetSync(row: {
    id: string;
    object: NewObject;
    status: "staging" | "staged_verified" | "committed";
    filename: string;
    mimeType: string;
    sizeBytes: number;
    sha256: string | null;
    expiresAt: number | null;
  }): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO _assets (id, object_key, object_key_id, status, filename, mime_type, size_bytes, sha256, ref_count, expires_at, orphan_since, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, NULL, ?)`,
      row.id,
      row.object.ref.objectKey,
      row.object.keyId,
      row.status,
      this.columns.assetFilename.encodeText(row.id, row.filename),
      row.mimeType,
      row.sizeBytes,
      row.sha256,
      row.expiresAt,
      Date.now(),
    );
    if (row.expiresAt !== null) this.scheduleTaskSync("asset_gc", row.expiresAt);
  }

  /**
   * A file's row as far as its object is concerned (`null` when there is no such file): by asset id,
   * or by the name of its current object (legacy URL tokens).
   */
  private assetRowSync(target: AssetTarget) {
    const [column, value] = "assetId" in target ? ["id", target.assetId] : ["object_key", target.objectKey];
    return (
      this.ctx.storage.sql
        .exec<AssetObjectRow & { id: string; status: string; mime_type: string; size_bytes: number }>(
          `SELECT id, object_key, object_key_id, status, mime_type, size_bytes FROM _assets WHERE ${column} = ?`,
          value,
        )
        .toArray()[0] ?? null
    );
  }

  /**
   * For the Worker serving a Worker-signed URL (`/v1/assets/get|put/...`): how to read (`"read"`)
   * or upload (`"upload"`, only while the file awaits its upload) a file's current object, with its
   * key. The URL names the file, not the object, so it keeps working when the object is renamed
   * (re-encryption). Fails like every entry once the database's key is revoked, so nothing is served.
   */
  async assetObject(
    target: AssetTarget,
    purpose: "read" | "upload",
  ): Promise<{ ref: StoredObjectRef; contentType: string; sizeBytes: number; cacheControl: string }> {
    this.getMetaOrThrow();
    let row = this.assetRowSync(target);
    if (purpose === "upload" && row?.status !== "staging") throw notAwaitingUploadError();
    if (!row) throw new FlamingoError("NOT_FOUND", "File not found.");
    if (purpose === "upload" && this.objects.uploads.hasUploadSync(row.id)) {
      throw new FlamingoError("INVALID_QUERY", "This file is uploaded in parts, not in one request.", {
        details: { assetId: row.id },
        hint: "Upload each part to its URL in the intent's multipart description, then complete the upload.",
      });
    }
    if (purpose === "upload" && row.object_key_id === null) {
      // A file from before the database encrypted its data, not re-encrypted yet: it is now, so
      // the upload never stores plaintext.
      await this.objects.encryptBeforeUpload(row.id);
      row = this.assetRowSync({ assetId: row.id });
      if (row?.status !== "staging") throw notAwaitingUploadError();
    }
    return {
      ref: await this.objects.ref(row),
      contentType: row.mime_type,
      sizeBytes: Number(row.size_bytes),
      cacheControl: contentCacheControl(),
    };
  }

  /**
   * For the Worker, once it has stored an upload where {@link assetObject} told it (`sha256`: of the
   * bytes it stored, computed as they passed through): confirm the file still has its object there.
   * The file may have expired while the upload ran, or moved to another object: then nothing may
   * stay under the name the upload wrote, which no file names, and the client is told to upload again.
   */
  async assetUploadStored(target: AssetTarget, objectKey: string, sha256: string): Promise<void> {
    this.getMetaOrThrow();
    const row = this.assetRowSync(target);
    // Recorded with the check: from here on re-encryption may not treat the file as having no bytes yet.
    if (row && this.objects.noteUploadedSync(row.id, objectKey, sha256)) return;
    // No record references this object (its file still awaited its upload), so no checkpoint's
    // record can either: it is not restorable content.
    if (!this.assetRowSync({ objectKey })) await this.objects.store.delete([objectKey]);
    throw row ? uploadTargetMovedError(row.id) : notAwaitingUploadError();
  }

  /**
   * For the Worker serving a multipart upload's part URL: where the part goes (with the object's
   * key), while the file awaits that upload and the part has that exact size.
   */
  async assetUploadPart(
    target: UploadTarget,
    part: { partNumber: number; sizeBytes: number },
  ): Promise<{ ref: StoredObjectRef; storageUploadId: string }> {
    this.getMetaOrThrow();
    return this.objects.uploads.partTarget(target, part);
  }

  /** For the Worker, once storage took a part (`etag`) or refused it (`null`: no such upload any longer). */
  async assetUploadPartStored(target: UploadTarget, part: { partNumber: number; sizeBytes: number; etag: string | null }): Promise<void> {
    this.getMetaOrThrow();
    return this.objects.uploads.partStored(target, part);
  }

  /** For the Worker serving a multipart upload's `POST`: assemble its parts into the file. */
  async completeAssetUpload(target: UploadTarget): Promise<{ assetId: string; status: "staging"; sizeBytes: number }> {
    this.getMetaOrThrow();
    return this.objects.uploads.complete(target);
  }

  /** For the Worker serving a multipart upload's `DELETE`: give it up, removing the file. */
  async abortAssetUpload(target: UploadTarget): Promise<{ assetId: string; aborted: true }> {
    this.getMetaOrThrow();
    return this.objects.uploads.abort(target);
  }

  /** For the Worker rendering this database's site preview: where to write it, and under which key. */
  async sitePreviewObject(): Promise<NewObject> {
    this.getMetaOrThrow();
    return this.objects.newSitePreview();
  }

  /**
   * For the Worker serving this database's stored site preview: how to read it, or `null` when it
   * must not be served (not this database's, or a legacy one stored without a customer key).
   */
  async storedSitePreviewObject(stored: { objectKey: string; keyId: string | null }): Promise<StoredObjectRef | null> {
    this.getMetaOrThrow();
    return this.objects.storedSitePreview(stored);
  }

  async createAssetIntent(
    auth: AuthContext,
    req: AssetIntentRequest,
  ): Promise<AssetIntentResponse> {
    const meta = this.assertOrg(auth);
    assertCanStageAssets(auth);
    this.objects.assertAcceptsSize(req.sizeBytes);
    await this.ensureQuota(meta, 1);

    // Every intent is a new file with its own object: nothing is shared between files.
    const assetId = createId("asset");
    const object = await this.objects.newAsset(assetId);
    const intent = await this.objects.uploadIntent(assetId, object.ref, {
      mimeType: req.mimeType,
      sizeBytes: req.sizeBytes,
      origin: this.env.PUBLIC_ORIGIN,
    });

    try {
      this.ctx.storage.transactionSync(() => {
        this.insertAssetSync({
          id: assetId,
          object,
          status: "staging",
          filename: req.filename,
          mimeType: req.mimeType,
          sizeBytes: req.sizeBytes,
          // Computed if the bytes pass through the Worker in one request (`assetUploadStored`).
          sha256: null,
          // A multipart upload's URLs live longer: the file awaits its upload until they expire.
          expiresAt: Math.max(Date.now() + ASSET_STAGING_TTL_MS, intent.expiresAt),
        });
        if (intent.upload) this.objects.uploads.openSync(assetId, intent.upload);
      });
    } catch (err) {
      // Not registered, so asset GC would never find it: abort the storage upload now.
      if (intent.upload) await this.objects.uploads.discard(intent.upload);
      throw err;
    }

    return { assetId, status: "staging", ...intent.fields };
  }

  /**
   * Store a small file (`< 1 MiB`, uploaded in one request through the Worker) under this
   * database's key and register it, verified and unreferenced until a record points at it.
   */
  async uploadSmallAsset(
    auth: AuthContext,
    input: { filename: string; mimeType: string; bytes: Uint8Array },
  ): Promise<{ assetId: string; status: "staged_verified"; sizeBytes: number; sha256: string }> {
    const meta = this.assertOrg(auth);
    assertCanStageAssets(auth);
    if (input.bytes.byteLength >= MAX_PROXY_ASSET_BYTES) {
      throw new FlamingoError("ASSET_TOO_LARGE", "Single-request uploads are limited to files < 1 MiB.", {
        hint: "Create an upload intent instead (assets_write({ action: 'upload', sizeBytes, ... })), then PUT the file to its uploadUrl.",
      });
    }
    await this.ensureQuota(meta, 1);
    return this.storeVerifiedAsset(auth, { assetId: createId("asset"), ...input });
  }

  /** Write a file's bytes to storage and register it as `staged_verified` (removing the object if that fails). */
  private async storeVerifiedAsset(
    auth: AuthContext,
    input: { assetId: string; filename: string; mimeType: string; bytes: Uint8Array },
  ): Promise<{ assetId: string; status: "staged_verified"; sizeBytes: number; sha256: string }> {
    const object = await this.objects.newAsset(input.assetId);
    const sha256 = await sha256Hex(input.bytes);
    await this.objects.store.put(object.ref, input.bytes, { contentType: input.mimeType });
    try {
      this.ctx.storage.transactionSync(() => {
        this.insertAssetSync({
          id: input.assetId,
          object,
          status: "staged_verified",
          filename: input.filename,
          mimeType: input.mimeType,
          sizeBytes: input.bytes.byteLength,
          sha256,
          expiresAt: Date.now() + ASSET_STAGING_TTL_MS,
        });
        this.chargeUsageSync(auth, "asset.ingress_bytes", input.bytes.byteLength, false);
      });
    } catch (err) {
      // Not registered, so asset GC would never find it: remove the object now.
      await this.objects.store.delete([object.ref.objectKey]);
      throw err;
    }
    return { assetId: input.assetId, status: "staged_verified", sizeBytes: input.bytes.byteLength, sha256 };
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
    const rec = this.getRecordSync(parsedPath.documentPath);
    if (!rec) {
      throw new FlamingoError("NOT_FOUND", `Record '${parsedPath.documentPath}' not found.`);
    }
    this.rules().assertAllowed({ method: "get", path: rec.path, auth: hydrated, resource: rec });

    const assetId = getAssetIdAtField(rec.data, input.field);
    if (!assetId) {
      throw new FlamingoError(
        "INVALID_QUERY",
        `Field '${input.field}' on '${rec.path}' does not hold an accessible { $asset } reference.`,
      );
    }

    const assetRow = this.editableAssetRowSync(assetId);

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

    const text = await this.objects.readText(assetRow);
    if (text === null) {
      throw new FlamingoError("NOT_FOUND", `The stored object of asset '${assetId}' is missing.`);
    }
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
   * store the edited text as a new file (its own immutable object), and swap `{ $asset }` on the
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

    const existingRec = this.getRecordSync(parsedPath.documentPath);
    if (!existingRec) {
      throw new FlamingoError("NOT_FOUND", `Record '${parsedPath.documentPath}' not found.`);
    }
    if (input.ifVersion !== undefined && existingRec.version !== input.ifVersion) {
      throw new FlamingoError(
        "VERSION_CONFLICT",
        `Version mismatch on '${parsedPath.documentPath}': expected v${input.ifVersion}, found v${existingRec.version}.`,
      );
    }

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

    const assetRow = this.editableAssetRowSync(previousAssetId);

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

    const sourceText = await this.objects.readText(assetRow);
    if (sourceText === null) {
      throw new FlamingoError("NOT_FOUND", `The stored object of asset '${previousAssetId}' is missing.`);
    }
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
    // The edited text is a new file with its own object.
    const newAssetId = createId("asset");
    await this.storeVerifiedAsset(hydrated, {
      assetId: newAssetId,
      filename: assetRow.filename,
      mimeType: assetRow.mime_type,
      bytes: newBytes,
    });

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
    };
  }

  /** An asset's row for text inspection and edits (filename decoded), or `null`. */
  private editableAssetRowSync(
    assetId: string,
  ): (AssetObjectRow & { id: string; filename: string; mime_type: string; size_bytes: number }) | null {
    const row = this.ctx.storage.sql
      .exec<AssetObjectRow & { id: string; filename: SqlStorageValue; mime_type: string; size_bytes: number }>(
        "SELECT id, object_key, object_key_id, filename, mime_type, size_bytes FROM _assets WHERE id = ?",
        assetId,
      )
      .toArray()[0];
    return row ? { ...row, filename: this.columns.assetFilename.decodeText(row.id, row.filename) ?? "" } : null;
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
          .exec<AssetObjectRow & { size_bytes: number }>(
            "SELECT object_key, object_key_id, size_bytes FROM _assets WHERE id = ?",
            assetId,
          )
          .toArray()[0];
        if (assetRow && assetRow.size_bytes <= MAX_EDITABLE_ASSET_BYTES) {
          html = await this.objects.readText(assetRow);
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

  /** Verify staging assets were uploaded (with the right size) before committing a record write. */
  private async verifyStagingAssetsInR2(assetIds: string[]): Promise<void> {
    if (assetIds.length === 0) return;
    for (const assetId of assetIds) {
      const row = this.ctx.storage.sql
        .exec<AssetObjectRow & { id: string; status: string; size_bytes: number }>(
          "SELECT id, object_key, object_key_id, status, size_bytes FROM _assets WHERE id = ?",
          assetId,
        )
        .toArray()[0];

      if (!row) {
        throw new FlamingoError("ASSET_NOT_UPLOADED", `Referenced asset '${assetId}' does not exist.`);
      }
      if (row.status === "committed" || row.status === "staged_verified") {
        continue;
      }
      const head = await this.objects.store.head(await this.objects.ref(row));
      if (!head && this.objects.uploads.hasUploadSync(assetId)) {
        throw new FlamingoError("ASSET_NOT_UPLOADED", `Asset '${assetId}' is uploaded in parts, and its upload has not been completed.`, {
          details: { assetId },
          hint: "Upload every part to its URL in the intent's multipart description, then POST to its complete URL before committing.",
        });
      }
      if (!head) {
        throw new FlamingoError(
          "ASSET_NOT_UPLOADED",
          `Asset '${assetId}' has not been uploaded to R2 yet.`,
          { details: { assetId } },
        );
      }
      if (head.sizeBytes !== row.size_bytes) {
        throw new FlamingoError(
          "ASSET_NOT_UPLOADED",
          `Asset '${assetId}' size mismatch: expected ${row.size_bytes} bytes, found ${head.sizeBytes}.`,
          { details: { assetId, expectedBytes: row.size_bytes, actualBytes: head.sizeBytes } },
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
      // Verified before the transaction, and removed since: asset GC claimed it (its upload expired,
      // or its retention as an orphan ended) while the write awaited storage.
      if (!row) {
        throw new FlamingoError("ASSET_NOT_UPLOADED", `Referenced asset '${id}' no longer exists (it expired, or was collected).`, {
          details: { assetId: id },
          hint: "Upload the file again and reference the new asset.",
        });
      }
      if (row.status === "staging") {
        this.chargeUsageSync(auth, "asset.ingress_bytes", row.size_bytes, false);
        // Verified there (an interrupted completion may have left its upload looking open): no
        // request may abort or change it any longer.
        this.objects.uploads.removeSync([id]);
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
        this.scheduleTaskSync("asset_gc", now + ASSET_ORPHAN_RETENTION_MS);
      } else {
        this.ctx.storage.sql.exec("UPDATE _assets SET ref_count = ? WHERE id = ?", nextCount, id);
      }
    }
  }

  /**
   * Set every file's reference count from these documents, which replaced the database's without
   * going through the writes that keep the counts (a snapshot restore). A file they reference is
   * committed again, however long it was an orphan; one they no longer reference is an orphan from now.
   */
  private recountAssetReferencesSync(records: readonly PlainRecordRow[]): void {
    const sql = this.ctx.storage.sql;
    const counts = new Map<string, number>();
    for (const record of records) {
      for (const id of extractAssetIds(JSON.parse(record.data_json))) counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    const now = Date.now();
    // Files awaiting their upload or commit have no references to count.
    const files = sql.exec<{ id: string; status: string }>("SELECT id, status FROM _assets WHERE status IN ('committed', 'orphan')").toArray();
    for (const file of files) {
      const count = counts.get(file.id) ?? 0;
      if (count > 0) {
        sql.exec("UPDATE _assets SET status = 'committed', ref_count = ?, expires_at = NULL, orphan_since = NULL WHERE id = ?", count, file.id);
      } else if (file.status === "committed") {
        sql.exec("UPDATE _assets SET ref_count = 0, status = 'orphan', orphan_since = ? WHERE id = ?", now, file.id);
        this.scheduleTaskSync("asset_gc", now + ASSET_ORPHAN_RETENTION_MS);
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

    const assetOrigin = origin ?? this.env.PUBLIC_ORIGIN;
    const expandedData = await expandAssetsInData(record.data, async (assetId) => {
      const row = this.ctx.storage.sql
        .exec<{ id: string; mime_type: string; size_bytes: number; sha256: string | null }>(
          "SELECT id, mime_type, size_bytes, sha256 FROM _assets WHERE id = ?",
          assetId,
        )
        .toArray()[0];
      if (!row) return null;

      const signed = await this.objects.downloadUrl(row.id, assetOrigin);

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

  /**
   * The row an idempotency key is stored under: one per principal (user, AgentSession, extension,
   * acting agent), so one caller's key never replays another caller's response.
   */
  private scopedIdempotencyKey(auth: AuthContext, key: string): string {
    return `${JSON.stringify([
      auth.principalType,
      auth.uid ?? "",
      auth.session?.id ?? "",
      auth.extensionId ?? "",
      auth.actorAgent?.id ?? "",
    ])}:${key}`;
  }

  /**
   * The response stored for `auth`'s retried request, or `null`. `requestHash` is the SHA-256 of
   * the request; it is stored like other content (sealed, bound to the principal's row).
   */
  private checkIdempotencySync<T>(auth: AuthContext, key: string, requestHash: string): T | null {
    const storageKey = this.scopedIdempotencyKey(auth, key);
    const row = this.ctx.storage.sql
      .exec<{ request_hash: SqlStorageValue; response_json: SqlStorageValue; expires_at: number }>(
        "SELECT request_hash, response_json, expires_at FROM _idempotency WHERE key = ?",
        storageKey,
      )
      .toArray()[0];
    if (!row || row.expires_at < Date.now()) return null;
    if (this.columns.idempotencyRequest.decodeText(storageKey, row.request_hash) !== requestHash) {
      throw new FlamingoError(
        "IDEMPOTENCY_CONFLICT",
        `Idempotency-Key '${key}' was already used with a different request payload.`,
      );
    }
    return this.columns.idempotencyResponse.decodeJson<T>(storageKey, row.response_json)!;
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
      this.columns.idempotencyRequest.encodeText(storageKey, requestHash),
      this.columns.idempotencyResponse.encodeJson(storageKey, response),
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
   * `flamingo:apis` and `flamingo:tools` documents need a developer and a valid definition (a
   * tool's source must load), and `$secret` plaintexts are replaced by markers and encrypted.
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
    if (collectionPath === RESERVED_TOOLS_COLLECTION) {
      this.assertDeveloper(hydrated, `install tools (${RESERVED_TOOLS_COLLECTION})`);
      await this.assertToolLoads(parseDocumentPath(docPath).id, data);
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

  /** A document as callers see it: its AgentSession participants as of now. */
  private getRecordSync(docPath: string): RecordEnvelope | null {
    const record = this.records.getSync(docPath);
    return record ? this.hydrateLiveParticipants(record) : null;
  }

  private writeSearchAndVectorIndexesSync(
    collectionPath: string,
    collectionName: string,
    docPath: string,
    data: Record<string, unknown>,
  ): void {
    const { bundle } = this.loadRulesSync();

    // 1. Opt-in Full-Text Search (FTS5): the fields its owner allowlisted to be stored unencrypted
    //    (see full-text-encryption.ts for exactly what an entry stores).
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
        const blob = this.codec.vectors.encode(docPath, field, encodeFloat32Vector(vec));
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

  /**
   * The `index_format` the index entries must have to be used: this format version, and keyed
   * hashes under the current data key (`<version>:hmac:<keyId>`). Anything else (an older format,
   * plain values a database stored before it encrypted its data, another data key) makes the
   * entries stale.
   */
  private expectedIndexFormatSync(): string {
    return `${INDEX_FORMAT_VERSION}:hmac:${this.keyring.currentKeyIdSync()}`;
  }

  /** What the full-text entries must have been built for to be used: this format version and the entries. */
  private expectedFullTextSync(): string {
    const { bundle } = this.loadRulesSync();
    return `${INDEX_FORMAT_VERSION}:${JSON.stringify(fullTextIndexSettings(bundle))}`;
  }

  /** Delete every index entry: one statement per table (see `IndexRebuild.resetSync`). */
  private deleteIndexEntriesSync(): void {
    this.ctx.storage.sql.exec("DELETE FROM _index_entries");
    this.ctx.storage.sql.exec("DELETE FROM _vector_entries");
    if (this.ftsAvailable) this.ctx.storage.sql.exec("DELETE FROM _fts_entries");
  }

  /** How index values are written and looked up: keyed hashes under the current data key. */
  private indexHasherSync(): IndexKeyHasher {
    return this.codec.indexHasher(this.keyring.currentSync().keyId);
  }

  /**
   * Whether queries may use the index entries. While they are stale (new field settings, an older
   * format, a database that just started encrypting its data), equality lookups scan and
   * full-text and vector queries do not use them; the rebuild runs from an alarm (after its
   * plaintext rows are re-encrypted, for a database that just started encrypting its data).
   */
  private indexesCurrentSync(): boolean {
    return this.scheduleReindexUnless(this.indexes.currentSync());
  }

  /** Whether full-text queries may use the full-text entries; like {@link indexesCurrentSync}. */
  private fullTextCurrentSync(): boolean {
    return this.scheduleReindexUnless(this.indexes.fullTextCurrentSync());
  }

  private scheduleReindexUnless(current: boolean): boolean {
    if (!current && !this.dataEncryption.migratingSync()) this.scheduleTaskSync("reindex", Date.now());
    return current;
  }

  /**
   * Rebuild the next batch of stale index entries (alarm task); the rest continues from the alarm.
   * A failed batch throws (the alarm retries it), and queries keep not using the stale entries meanwhile.
   */
  private rebuildStaleIndexesSync(): void {
    // Re-encrypting existing rows rebuilds the index once it completes.
    if (this.dataEncryption.migratingSync()) return;
    if (!this.indexes.rebuildBatchSync()) this.scheduleTaskSync("reindex", Date.now());
  }

  /**
   * Right after what made the index stale (outside the alarm), rebuild a first batch so a small
   * database is current at once; if it fails, the alarm takes over (and retries it).
   */
  private startIndexRebuildSync(): void {
    try {
      this.rebuildStaleIndexesSync();
    } catch (err) {
      console.error("An index rebuild batch failed; the alarm retries it.", err);
      this.scheduleTaskSync("reindex", Date.now());
    }
  }

  /** Rewrite one record's scalar, full-text and vector entries under the active field settings. */
  private reindexRecordSync({ record, collectionName }: StoredRecord): void {
    this.writeScalarIndexesSync(record.collection, collectionName, record.id, record.path, record.data);
    try {
      this.writeSearchAndVectorIndexesSync(record.collection, collectionName, record.path, record.data);
    } catch {
      // Ignore records whose existing data does not satisfy a newly added vector schema
    }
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
    hasher: IndexKeyHasher = this.indexHasherSync(),
  ): void {
    this.ctx.storage.sql.exec("DELETE FROM _index_entries WHERE record_path = ?", docPath);
    const { bundle } = this.loadRulesSync();
    for (const entry of extractIndexEntries(data, indexedFieldsFor(bundle.indexedFields, docPath), hasher)) {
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
    this.changeLog.appendSync({ seq: nextSeq, collectionPath, collectionName, before, after });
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
      this.records.insertSync(created, col.collectionName, dataJson);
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
      this.records.updateSync(parsedDoc.documentPath, { version: nextVersion, json: nextJson, updatedBy, updatedAt: nowIso });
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
        this.assertReservedDeleteAllowed(hydrated, parsedTarget.collectionPath);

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
        this.records.deleteSync(docPath);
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
              this.records.updateSync(inc.from_path, { version: refDoc.version + 1, json: JSON.stringify(cleaned), updatedAt: nowIso });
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
    const { matched, scoreByPath, rowsScanned, bytesScanned, indexUsed } = this.findAuthorizedQueryMatchesSync(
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
    return { pageSlice, nextCursor, rulesChecked: matched.length, rowsScanned, bytesScanned, indexUsed };
  }

  /** Expand a page's assets for the caller and charge the read. */
  private async finishQueryPage(
    hydrated: AuthContext,
    req: QueryRequest,
    page: QueryPage,
    origin?: string,
  ): Promise<QueryResponse> {
    const { pageSlice, nextCursor, rulesChecked, rowsScanned, bytesScanned, indexUsed } = page;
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
              scanLimit: MAX_QUERY_SCAN_DOCUMENTS,
              bytesScanned,
              scanLimitBytes: MAX_QUERY_SCAN_BYTES,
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
  ): { matched: RecordEnvelope[]; scoreByPath: Map<string, number>; rowsScanned: number; bytesScanned: number; indexUsed: string } {
    const scope = queryScopeOf(req);
    const { candidates, scoreByPath, indexUsed, bytesScanned } = this.queryCandidatesSync(scope, req);
    const matched = candidates.map((rec) => this.hydrateLiveParticipants(rec)).filter((rec) => matchesWhere(rec, req.where));
    const collectionPath = scope.kind === "collection" ? scope.collectionPath : null;
    this.rulesForPath(req.collection).assertQueryAllowed({
      auth: hydrated,
      scope: scope.kind === "collection" ? scope.collectionPath : scope.kind === "group" ? scope.collectionId : scope.prefix,
      collectionPath,
      ...(scope.kind === "collection" ? {} : { span: scope }),
      documents: matched,
      query: { limit: clampQueryLimit(req.limit), orderBy: req.orderBy },
      ...(onRead ? { onRead } : {}),
    });
    return { matched, scoreByPath, rowsScanned: candidates.length, bytesScanned, indexUsed };
  }

  /**
   * Every document a query could match, before `where` filtering: from the vector or full-text
   * index, an equality index, or the whole scope. Never more than the scan limits allow
   * (`MAX_QUERY_SCAN_DOCUMENTS` candidates, `MAX_QUERY_SCAN_BYTES` of them as stored): the
   * candidates are measured first, by a query that loads none of them (counting no further than
   * one past the document limit), and a query needing more fails (`SCAN_LIMIT_EXCEEDED`) before
   * loading any, rather than returning part of its matches, since ordering and the rules check
   * need all.
   *
   * Stale index entries (being rebuilt) are never used, since they could miss matches: equality
   * filters scan instead, vector queries score the documents themselves, and full-text queries
   * fail with the retryable `INDEX_REBUILDING`, as does a scan over a limit that the index would
   * have narrowed.
   */
  private queryCandidatesSync(scope: QueryScope, req: Pick<QueryRequest, "where" | "search" | "vector">): QueryCandidates {
    const { bundle } = this.loadRulesSync();
    const indexesCurrent = this.indexesCurrentSync();
    const plan = planIndexLookup(scope, req.where, bundle, this.indexHasherSync());
    const sql = this.ctx.storage.sql;
    // Every read below is measured first, by a query that loads no document body, vector or
    // rank: a query over a limit fails before the Durable Object loads what it would refuse.
    /** `rebuilding`: the current index would have narrowed these rows (so it is a matter of waiting). */
    const assertScannable = (size: ScanSize, indexUsed: string, rebuilding = false): number => {
      const reason = exceededScanLimit(size);
      if (reason) throw rebuilding ? indexRebuilding(scope, indexUsed) : scanLimitExceeded(scope, indexUsed, plan, reason);
      return size.bytes;
    };
    const scanRecords: ScanRecords = (condition, params, indexUsed, rebuilding = false) => {
      const bytesScanned = assertScannable(this.records.measureWhereSync(condition, params, SCAN_SQL_LIMIT), indexUsed, rebuilding);
      return { records: this.records.whereSync(condition, params, { limit: MAX_QUERY_SCAN_DOCUMENTS }), bytesScanned };
    };

    if (req.vector && !indexesCurrent) {
      return this.scoreVectorsWithoutIndexSync(scope, req.vector, (condition, params, indexUsed) =>
        scanRecords(condition, params, indexUsed, true),
      );
    }

    if (req.vector) {
      const { field, values: queryVec, minScore } = req.vector;
      const indexUsed = `idx_vec(${field})`;
      const within = scopeCondition(scope, "record_path");
      const entries = `FROM _vector_entries WHERE field = ? AND ${within.sql}`;
      const entryParams = [field, ...within.params];
      // Every entry is scored, and the document of every one may be loaded: both count.
      const bytesScanned = assertScannable(
        this.records.measureCandidatesSync(`SELECT record_path, octet_length(vec_blob) AS entry_bytes ${entries}`, entryParams, SCAN_SQL_LIMIT),
        indexUsed,
      );
      const vecRows = sql
        .exec<{ record_path: string; dimensions: number; metric: string; vec_blob: ArrayBuffer }>(
          `SELECT record_path, dimensions, metric, vec_blob ${entries} LIMIT ${MAX_QUERY_SCAN_DOCUMENTS}`,
          ...entryParams,
        )
        .toArray();
      const scoreByPath = new Map<string, number>();
      for (const vr of vecRows) {
        if (vr.dimensions !== queryVec.length) {
          throw new FlamingoError(
            "INVALID_QUERY",
            `Vector query dimension mismatch on field '${field}': expected ${vr.dimensions}, received ${queryVec.length}.`,
            { details: { field, expectedDimensions: vr.dimensions, actualDimensions: queryVec.length } },
          );
        }
        const metric = vr.metric === "dot" || vr.metric === "l2" ? vr.metric : "cosine";
        const vector = decodeFloat32Vector(this.codec.vectors.decode(vr.record_path, field, vr.vec_blob, vr.dimensions));
        const score = computeVectorScore(queryVec, vector, metric);
        if (minScore !== undefined && score < minScore) continue;
        scoreByPath.set(vr.record_path, score);
      }
      return { candidates: this.records.atPathsSync(scoreByPath.keys()), scoreByPath, indexUsed, bytesScanned };
    }

    if (req.search) {
      // Refuse what the index cannot answer (fields no entry declares, a scope no entry covers).
      assertFullTextSearchable(bundle.fullTextFields, scope, req.search.fields);
      if (!this.ftsAvailable) {
        throw new FlamingoError("INVALID_QUERY", "Full-text search (FTS5) is not available in this runtime.");
      }
      // BM25 ranking needs the full-text index itself: a stale one could miss matches.
      if (!this.fullTextCurrentSync()) throw indexRebuilding(scope, "fts5_bm25");
      const indexUsed = "fts5_bm25";
      const ftsQuery = buildSafeFts5Query(req.search.query);
      if (!ftsQuery) return { candidates: [], scoreByPath: new Map(), indexUsed, bytesScanned: 0 };
      const within = scopeCondition(scope, "record_path");
      const fields = req.search.fields ?? [];
      const matches = `FROM _fts_entries WHERE _fts_entries MATCH ? AND ${within.sql}
               ${fields.length > 0 ? `AND field IN (${fields.map(() => "?").join(", ")})` : ""}`;
      const matchParams = [ftsQuery, ...within.params, ...fields];
      // Measure the matching documents before ranking any: ranking reads every match, which for a
      // common word could be far more than a query may read.
      const bytesScanned = assertScannable(
        this.records.measureCandidatesSync(`SELECT DISTINCT record_path, 0 AS entry_bytes ${matches}`, matchParams, SCAN_SQL_LIMIT),
        indexUsed,
      );
      // One row per document: its best BM25 rank (SQLite's bm25() is negative, more negative = better).
      // bm25() only works in the full-text query itself, so its rows are materialized before grouping.
      const ftsRows = sql
        .exec<{ record_path: string; rank: number }>(
          `WITH ranked AS MATERIALIZED (SELECT record_path, bm25(_fts_entries) AS rank ${matches})
           SELECT record_path, MIN(rank) AS rank FROM ranked GROUP BY record_path`,
          ...matchParams,
        )
        .toArray();
      const scoreByPath = new Map(ftsRows.map((fr) => [fr.record_path, -Number(fr.rank)]));
      return { candidates: this.records.atPathsSync(scoreByPath.keys()), scoreByPath, indexUsed, bytesScanned };
    }

    const awaitingIndex = plan.lookup?.kind === "field" && !indexesCurrent;
    const lookup = awaitingIndex ? null : plan.lookup;
    const { sql: where, params, indexUsed } = candidateRecordsCondition(scope, lookup);
    const { records, bytesScanned } = scanRecords(where, params, indexUsed, awaitingIndex);
    return { candidates: records, scoreByPath: new Map(), indexUsed, bytesScanned };
  }

  /**
   * A vector query while the vector entries are stale: score each document of the scope from its
   * own data, exactly as its entry would (same field settings, same skipped documents).
   */
  private scoreVectorsWithoutIndexSync(
    scope: QueryScope,
    vector: NonNullable<QueryRequest["vector"]>,
    scanRecords: ScanRecords,
  ): QueryCandidates {
    const { field, values: queryVec, minScore } = vector;
    const { bundle } = this.loadRulesSync();
    const { sql: where, params, indexUsed } = candidateRecordsCondition(scope, null);
    const { records: documents, bytesScanned } = scanRecords(where, params, indexUsed);
    const scoreByPath = new Map<string, number>();
    const candidates: RecordEnvelope[] = [];
    for (const record of documents) {
      const spec = vectorFieldsFor(bundle.vectorFields, record.path)[field];
      if (!spec) continue;
      let values: number[] | null;
      try {
        values = extractVectorValue(record.data, field, spec);
      } catch {
        continue; // Not indexed either: its data does not satisfy the vector field's schema.
      }
      if (!values) continue;
      if (spec.dimensions !== queryVec.length) {
        throw new FlamingoError(
          "INVALID_QUERY",
          `Vector query dimension mismatch on field '${field}': expected ${spec.dimensions}, received ${queryVec.length}.`,
          { details: { field, expectedDimensions: spec.dimensions, actualDimensions: queryVec.length } },
        );
      }
      const score = computeVectorScore(queryVec, values, spec.metric);
      if (minScore !== undefined && score < minScore) continue;
      scoreByPath.set(record.path, score);
      candidates.push(record);
    }
    return { candidates, scoreByPath, indexUsed, bytesScanned };
  }

  /**
   * Check one batch precondition, inside the batch's transaction, against the database as it is
   * before the batch (`VERSION_CONFLICT` when it no longer holds). Reading counts as a read; the
   * caller (as `actor`, the tool that made it) must be allowed to read what it checks.
   */
  private checkBatchPreconditionSync(
    hydrated: AuthContext,
    actor: AuthContext,
    pre:
      | { op: "assert"; path: string; version: number | null }
      | {
          op: "assertQuery";
          query: QueryRequest;
          records: Array<{ path: string; version: number }>;
          nextCursor?: string | null;
        },
  ): void {
    if (pre.op === "assert") {
      const current = this.getRecordSync(pre.path);
      if (current) {
        this.rulesForPath(pre.path).assertAllowed({ method: "get", path: pre.path, auth: actor, resource: current });
      }
      this.chargeUsageSync(hydrated, "op.read", 1);
      const version = current?.version ?? null;
      if (version !== pre.version) {
        const state = (v: number | null) => (v === null ? "absent" : `at version ${v}`);
        throw new FlamingoError("VERSION_CONFLICT", `'${pre.path}' is ${state(version)}, not ${state(pre.version)}.`, {
          details: { path: pre.path, expectedVersion: pre.version, actualVersion: version },
        });
      }
      return;
    }
    const { pageSlice, nextCursor } = this.queryPageSync(actor, pre.query);
    this.chargeUsageSync(hydrated, "op.read", Math.max(1, pageSlice.length));
    const unchanged =
      pageSlice.length === pre.records.length &&
      pageSlice.every((r, i) => r.path === pre.records[i]!.path && r.version === pre.records[i]!.version) &&
      (pre.nextCursor === undefined || pre.nextCursor === nextCursor);
    if (!unchanged) {
      throw new FlamingoError("VERSION_CONFLICT", `The results of a query on '${pre.query.collection}' changed.`, {
        details: { collection: pre.query.collection },
      });
    }
  }

  /**
   * Apply `operations` atomically: at most {@link MAX_BATCH_OPS} writes, each authorized by
   * Security Rules, and at most {@link MAX_BATCH_ASSERTS} preconditions (`assert`, `assertQuery`),
   * all checked first against the database as it was before the batch. `actingTools` (the tool
   * runner's, one per operation) names the tool that made each operation, so Security Rules judge
   * it as that tool (`request.auth.token.flamingo.tool`).
   */
  async batch(
    auth: AuthContext,
    operations: BatchOperation[],
    opts?: {
      idempotencyKey?: string;
      ignoreHtmlErrors?: boolean;
      clientMutationId?: string;
      actingTools?: Array<string | null>;
    },
  ): Promise<{ results: unknown[]; commitSeq?: number }> {
    const meta = this.assertOrg(auth);
    const assertCount = operations.filter(isBatchAssertOperation).length;
    if (operations.length === 0 || operations.length - assertCount > MAX_BATCH_OPS || assertCount > MAX_BATCH_ASSERTS) {
      throw new FlamingoError(
        "INVALID_QUERY",
        `Batch must contain 1..${MAX_BATCH_OPS} write operations and at most ${MAX_BATCH_ASSERTS} preconditions.`,
      );
    }
    if (opts?.actingTools && opts.actingTools.length !== operations.length) {
      throw new FlamingoError("INVALID_QUERY", "actingTools must name one tool (or null) per operation.");
    }
    await this.ensureQuota(meta, operations.length);

    const hydrated = this.hydrateAuth(auth);
    /** Who Security Rules see making operation `index`: the caller, as the tool that made it. */
    const actingAuth = (index: number): AuthContext =>
      opts?.actingTools ? { ...hydrated, toolId: opts.actingTools[index] ?? null } : hydrated;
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
          index: number;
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
          index: number;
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
          index: number;
          parsedDoc: ReturnType<typeof parseDocumentPath>;
          path: string;
          ifVersion?: number;
          clientMutationId?: string;
        };
    type PreparedAssert =
      | { op: "assert"; index: number; path: string; version: number | null }
      | {
          op: "assertQuery";
          index: number;
          query: QueryRequest;
          records: Array<{ path: string; version: number }>;
          nextCursor?: string | null;
        };

    // Phase 1: Async preparation (extensions, identity minting, $dbRef, $secret encryption, R2/HTML checks).
    // No SQLite mutations occur until Phase 2's single atomic transactionSync().
    const preparedOps: PreparedBatchOp[] = [];
    const preparedAsserts: PreparedAssert[] = [];
    let lastWriteIndex = -1;
    operations.forEach((op, i) => {
      if (!isBatchAssertOperation(op)) lastWriteIndex = i;
    });
    const previewState = new Map<string, RecordEnvelope | null>();
    const readPreview = (path: string): RecordEnvelope | null =>
      previewState.has(path) ? previewState.get(path)! : this.getRecordSync(path);

    for (let i = 0; i < operations.length; i++) {
      const opItem = operations[i]!;
      const clientMutationId = i === lastWriteIndex ? opts?.clientMutationId : undefined;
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
          index: i,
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
          index: i,
          parsedDoc,
          path: parsedDoc.documentPath,
          ifVersion: opItem.ifVersion,
          existingBefore,
          updatedBy,
          prepared,
          dataJson,
          ...(clientMutationId ? { clientMutationId } : {}),
        });
      } else if (opItem.op === "delete") {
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
          index: i,
          parsedDoc,
          path: parsedDoc.documentPath,
          ifVersion: opItem.ifVersion,
          ...(clientMutationId ? { clientMutationId } : {}),
        });
      } else {
        const checked = BatchOperationSchema.safeParse(opItem);
        if (!checked.success || !isBatchAssertOperation(checked.data)) {
          throw new FlamingoError("INVALID_QUERY", `Invalid ${opItem.op} operation: ${checked.error?.issues[0]?.message ?? "malformed"}.`);
        }
        const pre = checked.data;
        if (pre.op === "assert") {
          const path = parseDocumentPath(pre.path).documentPath;
          await this.ensureExtensionLoaded(meta, path);
          preparedAsserts.push({ op: "assert", index: i, path, version: pre.version });
        } else {
          await this.ensureExtensionLoaded(meta, pre.query.collection);
          preparedAsserts.push({
            op: "assertQuery",
            index: i,
            query: pre.query,
            records: pre.records,
            ...(pre.nextCursor !== undefined ? { nextCursor: pre.nextCursor } : {}),
          });
        }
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

      // Preconditions first, against the database as it is before this batch.
      for (const pre of preparedAsserts) {
        this.checkBatchPreconditionSync(hydrated, actingAuth(pre.index), pre);
      }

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
          this.assertReservedDeleteAllowed(hydrated, item.parsedDoc.collectionPath);
          batchAfter.set(item.path, null);
          stagedOps.push({ op: item, before: current, after: null });
        }
      }

      // Authorize every operation with full visibility of both pre-batch (`get`/`exists`) and
      // final post-batch (`getAfter`/`existsAfter`) document states.
      for (const staged of stagedOps) {
        const rules = this.rulesForPath(staged.op.path);
        const actor = actingAuth(staged.op.index);
        if (staged.op.op === "create") {
          rules.assertAllowed({
            method: "create",
            path: staged.op.path,
            auth: actor,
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
            auth: actor,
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
            auth: actor,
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
        actor: AuthContext,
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
            auth: actor,
            resource: existing,
            time: nowDate,
            batchBefore,
            batchAfter,
          });
          this.assertReservedDeleteAllowed(hydrated, parsedTarget.collectionPath);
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

        this.records.deleteSync(docPath);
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
            maxSeq = Math.max(maxSeq, deleteOneInBatchSync(inc.from_path, false, actor));
          } else if (inc.on_delete === "nullify") {
            const refDoc = this.getRecordSync(inc.from_path);
            if (refDoc) {
              const cleaned = nullifyRefsToTarget(refDoc.data, docPath);
              this.records.updateSync(inc.from_path, { version: refDoc.version + 1, json: JSON.stringify(cleaned), updatedAt: nowIso });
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
          this.records.insertSync(created, item.col.collectionName, item.dataJson);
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
          this.records.updateSync(item.path, { version: updated.version, json: item.dataJson, updatedBy: item.updatedBy, updatedAt: nowIso });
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
          const delSeq = deleteOneInBatchSync(item.path, true, actingAuth(item.index), item.clientMutationId);
          commitSeq = Math.max(commitSeq, delSeq);
          rawResults.push({ deleted: true, path: item.path, commitSeq: delSeq });
        }
      }

      // One result per operation, in order: each write's, and `{ asserted: true }` for preconditions.
      const writeResults = rawResults.values();
      const results: unknown[] = operations.map((op) =>
        isBatchAssertOperation(op) ? assertedBatchResult(op) : writeResults.next().value,
      );
      const out = commitSeq > 0 ? { results, commitSeq } : { results };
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

  /* ----------------------------- Tools (`flamingo:tools`) ----------------------------- */

  /** Refuse (`INVALID_QUERY`) a `flamingo:tools` document that is not a tool, or whose source does not load. */
  private async assertToolLoads(name: string, data: Record<string, unknown>): Promise<void> {
    const definition = parseToolDefinition(name, data);
    const meta = this.getMetaOrThrow();
    const runtime = new WorkerLoaderToolRuntime(this.env.LOADER, `${meta.orgId}/${meta.databaseId}`);
    const thrown = await runtime.check({
      key: null,
      source: definition.source,
      limits: { cpuMs: TOOL_CPU_LIMITS_MS[definition.kind] },
    });
    if (thrown) {
      throw new FlamingoError("INVALID_QUERY", `Tool '${name}' does not load: ${thrown.name}: ${thrown.message}`, {
        details: { tool: name, ...(thrown.stack ? { stack: thrown.stack } : {}) },
        hint: "A tool's source is one ES module whose default export is an async function of (input, ctx); it cannot import other modules.",
      });
    }
  }

  /** The tool stored at `record`, or `null` when the document is not a valid tool (written before validation, or by a restore). */
  private storedToolSync(record: RecordEnvelope): ToolDefinition | null {
    try {
      return parseToolDefinition(record.id, record.data);
    } catch {
      return null;
    }
  }

  /** The tools this caller may call (`allow invoke`; `internal` ones only for tools), without their source. */
  async listTools(auth: AuthContext): Promise<ToolInfo[]> {
    this.assertOrg(auth);
    const hydrated = this.hydrateAuth(auth);
    const rules = this.rules();
    return this.records
      .whereSync("collection_path = ?", [RESERVED_TOOLS_COLLECTION], { orderBy: "path" })
      .flatMap((record) => {
        const definition = this.storedToolSync(record);
        if (!definition || (definition.visibility === "internal" && !hydrated.toolId)) return [];
        const allowed = rules.authorize({ method: "invoke", path: record.path, auth: hydrated, resource: record }).allowed;
        return allowed ? [toolInfo(record.id, definition)] : [];
      });
  }

  /**
   * Authorize a call of the tool `name` and hand the runner what it needs: the tool exists (and is
   * public, unless a tool calls it), `allow invoke` admits the caller, the credential carries the
   * scope the tool's kind needs (`data:read` for queries, `data:write` otherwise), and quota
   * remains. Counts one `tool.call`.
   */
  async prepareToolCall(auth: AuthContext, name: string): Promise<ToolPlan> {
    const meta = this.assertOrg(auth);
    const hydrated = this.hydrateAuth(auth);
    const record = TOOL_NAME_RE.test(name) ? this.getRecordSync(`${RESERVED_TOOLS_COLLECTION}/${name}`) : null;
    const definition = record ? this.storedToolSync(record) : null;
    if (!record || !definition || (definition.visibility === "internal" && !hydrated.toolId)) {
      throw new FlamingoError("NOT_FOUND", `This database has no tool '${name}'.`, {
        details: { tool: name },
        hint: "List the tools you may call with tools_manage({ action: 'list' }).",
      });
    }
    this.rules().assertAllowed({ method: "invoke", path: record.path, auth: hydrated, resource: record });
    const scope = definition.kind === "query" ? "data:read" : "data:write";
    if (!hasScope(hydrated, scope)) {
      throw new FlamingoError("FORBIDDEN_SCOPE", `Calling the ${definition.kind} tool '${name}' needs the '${scope}' scope.`, {
        details: { tool: name, requiredScope: scope },
      });
    }
    await this.ensureQuota(meta, 1);
    this.chargeUsageSync(hydrated, "tool.call", 1);
    return { definition, caller: toolCallerOf(hydrated), showLogs: isDatabaseDeveloper(hydrated) };
  }

  /** The same for `tools_run` code, which may read and write (`data:write`). Counts one `tool.call`. */
  async prepareToolRun(auth: AuthContext): Promise<Omit<ToolPlan, "definition">> {
    const meta = this.assertOrg(auth);
    const hydrated = this.hydrateAuth(auth);
    if (!hasScope(hydrated, "data:write")) {
      throw new FlamingoError("FORBIDDEN_SCOPE", "Running code against a database needs the 'data:write' scope.", {
        details: { requiredScope: "data:write" },
      });
    }
    await this.ensureQuota(meta, 1);
    this.chargeUsageSync(hydrated, "tool.call", 1);
    return { caller: toolCallerOf(hydrated), showLogs: isDatabaseDeveloper(hydrated) };
  }

  /** Add a finished tool run to the log: its console output, and its failure. */
  async recordToolRun(auth: AuthContext, run: ToolRunRecord): Promise<void> {
    this.assertOrg(auth);
    const actor = this.actorFromAuth(this.hydrateAuth(auth));
    const route = run.tool ?? "tools_run";
    const details = { kind: run.kind, attempts: run.attempts, durationMs: run.durationMs };
    const entries: NewLogEntry[] = run.logs.map((line) => ({
      level: line.level,
      source: "tool",
      message: line.message.slice(0, MAX_LOG_MESSAGE_LENGTH),
      route,
      actor,
      details,
    }));
    if (run.droppedLogs > 0) {
      entries.push({
        level: "warn",
        source: "tool",
        message: `${run.droppedLogs} more console ${run.droppedLogs === 1 ? "line was" : "lines were"} not kept (a run keeps ${run.logs.length}).`,
        route,
        actor,
        details,
      });
    }
    if (!run.ok && run.error) {
      entries.push({
        level: "error",
        source: "tool",
        message: `${route} failed: ${run.error.message}`.slice(0, MAX_LOG_MESSAGE_LENGTH),
        code: run.error.code,
        route,
        actor,
        details,
      });
    }
    this.logs.append(entries);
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
        hint: `A database owner can install one in ${RESERVED_APIS_COLLECTION} (MCP: apis_manage({ action: 'install' })).`,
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
      this.columns.secretRequestLabel.encodeText(id, input.label ?? null),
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
        label: SqlStorageValue;
        expires_at: number;
        fulfilled_at: number | null;
      }>("SELECT id, record_path, field_path, label, expires_at, fulfilled_at FROM _secret_requests WHERE id = ?", id)
      .toArray()[0];
    if (!row) throw new FlamingoError("NOT_FOUND", `Secret request '${id}' not found.`);
    return {
      id: row.id,
      path: row.record_path,
      field: row.field_path,
      label: this.columns.secretRequestLabel.decodeText(row.id, row.label),
      expiresAt: Number(row.expires_at),
      fulfilledAt: row.fulfilled_at === null ? null : Number(row.fulfilled_at),
    };
  }

  /* ----------------------------- `flamingo:pages` Static Site Resolution ----------------------------- */

  private computeSiteSummarySync(): DatabaseSiteSummary {
    const pages = this.records.whereSync("collection_path = ?", [RESERVED_PAGES_COLLECTION], { orderBy: "id ASC" });

    if (pages.length === 0) {
      return { hasSite: false, siteRoute: null, siteUpdatedAt: null, siteRevision: null };
    }

    let hasRootHtml = false;
    const otherHtmlRoutes: string[] = [];
    let maxUpdatedAt: string | null = null;
    const fingerprintParts: string[] = [];

    for (const page of pages) {
      if (!maxUpdatedAt || page.updatedAt > maxUpdatedAt) {
        maxUpdatedAt = page.updatedAt;
      }
      fingerprintParts.push(`${page.id}@${page.version}:${page.updatedAt}`);
      const data = page.data;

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

  /**
   * What the organization keeps about this database's hosted site (its database list, the
   * console's site link and preview). It holds nothing derived from its pages' content (which the
   * database's key protects): its entry route only when that is `/`, otherwise none (`null`; the
   * console opens the site at `/`, and the preview asks for the route with {@link siteEntryRoute}).
   * The revision is a fingerprint of page ids, versions and update times, which stay readable anyway.
   */
  private siteSummaryForOrgSync(): DatabaseSiteSummary {
    const summary = this.computeSiteSummarySync();
    return summary.siteRoute === "/" ? summary : { ...summary, siteRoute: null };
  }

  /** The site summary for the organization (see {@link siteSummaryForOrgSync}). */
  async getSiteSummary(): Promise<DatabaseSiteSummary> {
    if (!this.getMetaValue("database_id")) {
      return { hasSite: false, siteRoute: null, siteUpdatedAt: null, siteRevision: null };
    }
    return this.siteSummaryForOrgSync();
  }

  /** The route the site opens at (for the Worker rendering its preview; never stored outside this database). */
  async siteEntryRoute(): Promise<string | null> {
    if (!this.getMetaValue("database_id")) return null;
    return this.computeSiteSummarySync().siteRoute;
  }

  private async syncSiteSummaryToOrg(meta: DbMeta): Promise<void> {
    const summary = this.siteSummaryForOrgSync();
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

    const pages = this.records.whereSync("collection_path = ?", [RESERVED_PAGES_COLLECTION]);

    let matched: RecordEnvelope | null = null;
    for (const targetRoute of candidates) {
      matched = pages.find((page) => page.data.route === targetRoute) ?? null;
      if (matched) break;
    }
    // SPA fallback if any page sets `spaFallback: true`
    matched ??= pages.find((page) => page.data.spaFallback === true) ?? null;
    const matchedRec = matched ? this.hydrateLiveParticipants(matched) : null;

    this.chargeUsageSync(hydrated, "op.read", 1);
    if (!matchedRec) return null;

    const rules = this.rules();
    rules.assertAllowed({ method: "get", path: matchedRec.path, auth: hydrated, resource: matchedRec });

    const data = matchedRec.data;
    const route = typeof data.route === "string" ? data.route : cleanRoute;
    // A page that does not say how it may be cached is not stored.
    const cacheControl = contentCacheControl(typeof data.cacheControl === "string" && data.cacheControl.trim() ? data.cacheControl : "no-store");
    // From everything the response is made of (a page backed by a file names it, and a file's
    // bytes never change): a version number would not do, since a rollback can reuse one.
    const etag = `"p-${(await sha256Hex(JSON.stringify(data))).slice(0, 32)}"`;

    const hideChrome = data.hideChrome === true;
    const themeMode: PageThemeMode | undefined =
      data.theme === "none" || data.theme === "flamingo" ? data.theme : undefined;

    // Serve R2-backed $asset if present
    const assetObj = data.asset as { $asset?: string } | undefined;
    if (assetObj && typeof assetObj.$asset === "string") {
      const assetRow = this.ctx.storage.sql
        .exec<AssetObjectRow & { mime_type: string }>(
          "SELECT object_key, object_key_id, mime_type FROM _assets WHERE id = ?",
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
        object: await this.objects.ref(assetRow),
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
    // Read before the bookmark is taken: if the database had re-encrypted everything it stored
    // in plaintext then, the bookmark has too (a rollback to a checkpoint from before is refused).
    const encryptionState = this.dataEncryption.checkpointStateSync();
    let bookmark: string;
    try {
      bookmark = await this.ctx.storage.getCurrentBookmark();
    } catch {
      bookmark = `local_${Date.now()}`;
    }
    const checkpointId = createId("checkpoint");
    const createdAt = new Date().toISOString();
    const snapshot: CheckpointSnapshot = {
      records: this.records.plainRowsSync(),
      refs: this.ctx.storage.sql.exec("SELECT * FROM _refs").toArray(),
      rules: this.ctx.storage.sql.exec("SELECT * FROM _rules").toArray(),
      dbRoles: this.ctx.storage.sql.exec("SELECT * FROM _db_roles").toArray(),
      secrets: this.ctx.storage.sql.exec("SELECT * FROM _secrets").toArray(),
      apiConnections: this.ctx.storage.sql.exec("SELECT * FROM _api_connections").toArray(),
    };
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        "INSERT INTO _checkpoints (checkpoint_id, bookmark, label, created_at, encryption_state) VALUES (?, ?, ?, ?, ?)",
        checkpointId,
        bookmark,
        this.columns.checkpointLabel.encodeText(checkpointId, label ?? null),
        createdAt,
        encryptionState,
      );
      this.checkpointParts.writeSync(checkpointId, snapshot);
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

  /**
   * Roll the database back to a checkpoint. Where the platform keeps point-in-time history, this
   * arms the restore and returns `restart: true`: the restore happens when the object restarts,
   * which the next entry into this session does (see {@link prepareEntry}); the caller then
   * records the rollback in the restored session ({@link recordRestoredRollback}: an entry written
   * here would be restored away). Use `rollbackDatabase` (`rollback.ts`), which does both.
   * Otherwise (a runtime without point-in-time history: local development, self-hosted workerd
   * in production) the checkpoint's snapshot is restored here, and recorded. Either way every
   * LiveQuery socket is closed, so clients subscribe again to the restored state.
   */
  async rollbackToCheckpoint(auth: AuthContext, checkpointId: string): Promise<RollbackResult> {
    const meta = this.assertOrg(auth);
    const hydrated = this.rollbackCallerSync(auth);
    const stored = this.ctx.storage.sql
      .exec<{
        bookmark: string;
        label: SqlStorageValue;
        snapshot_json: SqlStorageValue;
        created_at: string;
        encryption_state: CheckpointEncryption | null;
      }>(
        "SELECT bookmark, label, snapshot_json, created_at, encryption_state FROM _checkpoints WHERE checkpoint_id = ?",
        checkpointId,
      )
      .toArray()[0];
    if (!stored) {
      throw new FlamingoError("NOT_FOUND", `Checkpoint '${checkpointId}' not found.`);
    }
    assertWithinRestoreWindow(checkpointId, stored.created_at, Date.now());
    // Both ways of restoring (the bookmark, the local snapshot) follow the same rule.
    this.dataEncryption.assertRestorableSync(checkpointId, stored.encryption_state);
    const row = {
      bookmark: stored.bookmark,
      label: this.columns.checkpointLabel.decodeText(checkpointId, stored.label),
      snapshot:
        this.checkpointParts.readSync<CheckpointSnapshot>(checkpointId) ??
        this.columns.checkpointSnapshot.decodeJson<CheckpointSnapshot>(checkpointId, stored.snapshot_json),
    };
    // The restore brings back `_keys` as they were, possibly wrapped by a provider the organization
    // has left since: queue the database for a rewrap (first, so a rollback never skips it). Keys
    // are refused to rewraps from before the call: one run against them would find them current
    // and dequeue the database, and the restore would then bring back keys with nothing queued.
    this.restorePending = true;
    try {
      await this.env.ORG_DO.getByName(doNames.org(meta.orgId)).enqueueKeyRewrap(meta.databaseId);
    } catch (err) {
      this.restorePending = false;
      throw err;
    }
    const result = { restored: true as const, checkpointId, bookmark: row.bookmark, label: row.label ?? null };
    try {
      await this.ctx.storage.onNextSessionRestoreBookmark(row.bookmark);
      this.restoreArmed = true;
      this.closeSocketsForRollback();
      return { ...result, restart: true };
    } catch (err) {
      // No restore is armed: this session's keys stay (the snapshot fallback below keeps them).
      this.restorePending = false;
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes("point-in-time recovery") || !row.snapshot) {
        throw err;
      }
      // Runtimes without SQLite point-in-time bookmarks (local development, self-hosted workerd):
      // atomically restore records, indexes, refs, rules, and DB roles from the checkpoint snapshot.
      // Restored documents are encoded as the database encodes data now, whatever form they were
      // in when the checkpoint was taken, and indexes are rebuilt to match.
      const snap = row.snapshot;
      this.ctx.storage.transactionSync(() => {
        this.records.deleteAllSync();
        this.ctx.storage.sql.exec("DELETE FROM _refs");
        this.ctx.storage.sql.exec("DELETE FROM _rules");
        this.ctx.storage.sql.exec("DELETE FROM _db_roles");

        this.records.restoreSync(snap.records);
        // Files are not in the snapshot (a bookmark restore brings their rows back with the documents).
        this.recountAssetReferencesSync(snap.records);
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
        // Indexes are rebuilt for the restored documents under the restored field settings.
        this.cachedRules = null;
        this.indexes.resetSync();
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
              `INSERT INTO _secrets (record_path, field_path, key_id, iv, ct, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
              sec.record_path,
              sec.field_path,
              sec.key_id ?? LEGACY_KEY_ID,
              sec.iv,
              sec.ct,
              sec.updated_at,
            );
          }
        }
        {
          for (const c of snap.apiConnections ?? []) {
            this.ctx.storage.sql.exec(
              `INSERT INTO _api_connections (api_id, principal, key_id, iv, ct, expires_at, scopes_json, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              c.api_id,
              c.principal,
              c.key_id ?? LEGACY_KEY_ID,
              c.iv,
              c.ct,
              c.expires_at ?? null,
              c.scopes_json,
              c.created_at,
              c.updated_at,
            );
          }
        }
        // Older checkpoints may hold values sealed before data keys existed.
        this.legacySecrets.restartSync();
        this.scheduleLegacyResealSync();
      });
      this.cachedRules = null;
      this.startIndexRebuildSync();
      this.recordRollbackSync(hydrated, result);
      await this.syncSiteSummaryToOrg(meta);
      this.closeSocketsForRollback();
      return { ...result, restart: false };
    }
  }

  /**
   * In the session a restore started (after {@link rollbackToCheckpoint} returned `restart: true`):
   * record the rollback, and have the organization refresh the database's site information.
   */
  async recordRestoredRollback(auth: AuthContext, rollback: Omit<RollbackResult, "restart">): Promise<void> {
    const meta = this.assertOrg(auth);
    // Only someone who may roll the database back may record a rollback in its audit log.
    this.recordRollbackSync(this.rollbackCallerSync(auth), rollback);
    // Clear cached site metadata so OrgDO lazily refreshes it from the restored database.
    await this.env.ORG_DO.getByName(doNames.org(meta.orgId))
      .resetDatabaseSiteInfo(meta.databaseId)
      .catch(() => {});
  }

  /** `auth` as this database sees it, if it may roll the database back (an owner or developer). */
  private rollbackCallerSync(auth: AuthContext): AuthContext {
    const hydrated = this.hydrateAuth(auth);
    if (!isDatabaseDeveloper(hydrated)) {
      throw new FlamingoError("FORBIDDEN_SCOPE", "Only a database owner/developer can rollback a database.");
    }
    return hydrated;
  }

  /**
   * Close every LiveQuery socket (1012, service restart) once a rollback has replaced, or is about
   * to replace, what their subscriptions were built from: clients reconnect and subscribe afresh.
   */
  private closeSocketsForRollback(): void {
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.close(1012, "Database rolled back to a checkpoint");
      } catch {
        // Already closed.
      }
    }
  }

  private recordRollbackSync(auth: AuthContext, rollback: Omit<RollbackResult, "restart">): void {
    this.recordAuditSync({
      action: "checkpoint.rollback",
      resourceType: "checkpoint",
      resourceId: rollback.checkpointId,
      resourceName: rollback.label ?? rollback.checkpointId,
      actor: this.actorFromAuth(auth),
      details: { bookmark: rollback.bookmark, ...(rollback.label ? { label: rollback.label } : {}) },
    });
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

    const pages: Array<{ route: string; contentType: string }> = [];
    for (const { data } of this.records.whereSync("collection_path = ?", [RESERVED_PAGES_COLLECTION], { orderBy: "id ASC", limit: 100 })) {
      if (typeof data.route === "string") {
        pages.push({ route: data.route, contentType: typeof data.contentType === "string" ? data.contentType : "text/html" });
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
    } else if (collectionPath === RESERVED_TOOLS_COLLECTION) {
      this.recordAuditSync({
        action: "tools.install",
        resourceType: "tool",
        resourceId: id,
        resourceName: id,
        actor: this.actorFromAuth(auth),
        details: { op, ...(typeof data.kind === "string" ? { kind: data.kind } : {}) },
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
    } else if (collectionPath === RESERVED_TOOLS_COLLECTION) {
      this.recordAuditSync({
        action: "tools.remove",
        resourceType: "tool",
        resourceId: id,
        resourceName: id,
        actor: this.actorFromAuth(auth),
        details: {},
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
    const id = createAuditId(ts);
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
    const audit = this.columns.audit;
    this.ctx.storage.sql.exec(
      `INSERT INTO _audit_log
       (id, action, resource_type, resource_id, resource_name, actor_id, actor_type, actor_name, agent_id, agent_name, agent_kind, session_id, source, actor_json, details_json, created_at, ts)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      entry.action,
      entry.resourceType,
      entry.resourceId,
      audit.resource_name.encodeText(id, entry.resourceName ?? null),
      actor.id,
      actor.type,
      audit.actor_name.encodeText(id, actor.name ?? null),
      actor.agentId ?? null,
      audit.agent_name.encodeText(id, actor.agentName ?? null),
      actor.agentKind ?? null,
      actor.sessionId ?? null,
      actor.source ?? null,
      audit.actor_json.encodeJson(id, actor),
      audit.details_json.encodeJson(id, entry.details ?? {}),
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
        resource_name: SqlStorageValue;
        actor_json: SqlStorageValue;
        details_json: SqlStorageValue;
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
        resourceName: this.columns.audit.resource_name.decodeText(r.id, r.resource_name),
        actor: this.columns.audit.actor_json.decodeJson<AuditActor>(r.id, r.actor_json)!,
        details: this.columns.audit.details_json.decodeJson<Record<string, unknown>>(r.id, r.details_json) ?? {},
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
      const minSeq = this.changeLog.minSeqSync();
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

      const changes = this.changeLog.rangeSync(req.afterSeq, snapshotSeq);

      const rules = this.rules();
      const ruleQuery = { limit: clampQueryLimit(limit), orderBy: req.orderBy };
      const readable = (rec: RecordEnvelope) =>
        rules.authorize({ method: "list", path: rec.path, auth: hydrated, resource: rec, query: ruleQuery }).allowed;

      for (const lr of changes) {
        const { before, after } = lr;
        const docPath = after?.path ?? before?.path ?? "";
        const matchesScope = isRecursive
          ? matchesSubtreePrefix(normalizedCol, docPath)
          : isGroup
            ? lr.collectionName === normalizedCol
            : lr.collectionPath === normalizedCol;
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
    if (!preAuth.scopes.includes("*") && !preAuth.scopes.includes("data:read")) {
      return jsonError(
        new FlamingoError("FORBIDDEN_SCOPE", "This token lacks the 'data:read' scope.", {
          details: { requiredScope: "data:read" },
        }),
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
    this.storeSocketAuthSync(socketId, preAuth);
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
        if (!freshAuth.scopes.includes("*") && !freshAuth.scopes.includes("data:read")) {
          throw new FlamingoError("FORBIDDEN_SCOPE", "This token lacks the 'data:read' scope.", {
            details: { requiredScope: "data:read" },
          });
        }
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
        this.storeSocketAuthSync(attachment.socketId, freshAuth);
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
        this.columns.subscriptionQueryHash.encodeText([attachment.socketId, frame.subId], queryHash),
        this.columns.subscriptionFilter.encodeJson([attachment.socketId, frame.subId], {
          where: frame.where,
          orderBy: frame.orderBy,
          limit: frame.limit,
        }),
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
          const minSeq = this.changeLog.minSeqSync();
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

          const replayChanges: LiveQueryChange[] = [];
          for (const lr of this.changeLog.rangeSync(frame.afterSeq, snapshotSeq)) {
            const docPath = lr.after?.path ?? lr.before?.path ?? "";
            const matchesScope = isRecursive
              ? matchesSubtreePrefix(normalizedCol, docPath)
              : isGroup
                ? lr.collectionName === normalizedCol
                : lr.collectionPath === normalizedCol;
            if (!matchesScope) continue;
            replayChanges.push(lr);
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

  /** Forget a socket's subscriptions and caller; `chargeUsage: false` when its caller cannot be read. */
  private cleanupSocket(ws: WebSocket, chargeUsage = true): void {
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
    const auth = chargeUsage ? this.socketAuth(attachment) : null;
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

  /**
   * The documents in a subscription's scope, for re-checking it after a document its rules read
   * changed. No more than a query may scan (`MAX_QUERY_SCAN_DOCUMENTS`): the subscription's own
   * query was refused over that.
   */
  private listCandidateRecordsForSubSync(sub: {
    collection_path: string;
    collection_group: number;
    recursive: number;
  }): RecordEnvelope[] {
    const scope: QueryScope =
      sub.recursive === 1
        ? { kind: "subtree", prefix: sub.collection_path || "*" }
        : sub.collection_group === 1
          ? { kind: "group", collectionId: sub.collection_path }
          : { kind: "collection", collectionPath: sub.collection_path };
    const { sql, params } = scopeCondition(scope, "path");
    return this.records
      .whereSync(sql, params, { limit: MAX_QUERY_SCAN_DOCUMENTS })
      .map((record) => this.hydrateLiveParticipants(record));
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
      const lookupUid = raw ? this.memberLookupUid(raw) : null;
      if (raw && lookupUid && !memberLookups.has(lookupUid)) {
        memberLookups.set(lookupUid, { orgId: raw.orgId, uid: lookupUid });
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
      const lookupUid = this.memberLookupUid(rawSubAuth);
      const refreshed = this.applyFreshMember(
        rawSubAuth,
        lookupUid ? (memberByUid.get(lookupUid) ?? null) : null,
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
        this.storeSocketAuthSync(target.att.socketId, refreshed.auth);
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
          query_hash: SqlStorageValue;
          filter_json: SqlStorageValue;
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

        const subKey = [sub.socket_id, sub.sub_id];
        const parsed =
          this.columns.subscriptionFilter.decodeJson<{
            where?: QueryWhere;
            orderBy?: OrderByClause[];
            limit?: number;
          }>(subKey, sub.filter_json) ?? {};
        const queryHash = this.columns.subscriptionQueryHash.decodeText(subKey, sub.query_hash)!;
        let subFilter = filterByQueryHash.get(queryHash);
        if (!subFilter) {
          subFilter = {
            matchedBefore: before !== null && matchesWhere(before, parsed.where),
            matchedAfter: after !== null && matchesWhere(after, parsed.where),
          };
          filterByQueryHash.set(queryHash, subFilter);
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
            filter_json: SqlStorageValue;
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

          const parsed =
            this.columns.subscriptionFilter.decodeJson<{
              where?: QueryWhere;
              orderBy?: OrderByClause[];
              limit?: number;
            }>([depSub.socket_id, depSub.sub_id], depSub.filter_json) ?? {};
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
      const lookupUid = this.memberLookupUid(waiter.auth);
      if (lookupUid && !memberLookups.has(lookupUid)) {
        memberLookups.set(lookupUid, { orgId: waiter.auth.orgId, uid: lookupUid });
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
        const lookupUid = this.memberLookupUid(waiter.auth);
        const refreshed = this.applyFreshMember(
          waiter.auth,
          lookupUid ? (memberByUid.get(lookupUid) ?? null) : null,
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

  /* ----------------------------- Data Keys (for OrgDO rewraps) ----------------------------- */

  /**
   * This database's data keys as their providers wrapped them (no key material in the clear), and
   * whether its first key is being created (it is then stored soon, wrapped by whichever provider
   * the organization had when it wrapped it).
   */
  async listWrappedKeys(): Promise<WrappedDataKeys> {
    if (this.restorePending) {
      throw new FlamingoError("VERSION_CONFLICT", "This database is being restored to a checkpoint; its keys change when it restarts.", {
        hint: "Retry after the restore: the rewrap retries on its own.",
      });
    }
    return { keys: this.keyring.listWrappedSync(), firstKeyPending: this.keyring.creatingFirstKeySync() };
  }

  /** Store a data key rewrapped by another provider, if it is still wrapped as `expected`. */
  async replaceWrappedKey(input: { keyId: string; expected: string; next: WrappedDataKey }): Promise<boolean> {
    return this.keyring.replaceWrappedSync(input);
  }

  /* ----------------------------- Data encryption ----------------------------- */

  /** Whether the organization's own KMS key (not Flamingo's platform key) wraps this database's data key. */
  private usesCustomerKeySync(): boolean {
    const provider = this.keyring.currentProviderSync();
    return provider !== null && provider !== "platform";
  }

  /** Whether the organization's own KMS key wraps this database's data key (see {@link usesCustomerKeySync}). */
  async usesCustomerKey(): Promise<boolean> {
    this.getMetaOrThrow();
    return this.usesCustomerKeySync();
  }

  /**
   * One-time storage upgrades for a database created before every database encrypted its data
   * (schema-time work: run from the constructor, before any entry, and needing no key):
   *
   * - it starts encrypting ({@link DataEncryption.upgradeSync}): every value it writes from now on
   *   is sealed, and what it stored in plaintext is re-encrypted from the alarm;
   * - its rules' full-text entries become explicit about what they store unencrypted. A database
   *   that stored plaintext indexed every entry's text in plaintext, so each entry without the
   *   `unencrypted: true` marker gets it, and its search keeps exactly the exposure it had. One that
   *   already encrypted (under its organization's own key) indexed only marked entries, and ignored
   *   the others: those are removed, which changes nothing it indexes or stores. Either change is
   *   reported with the rules (`fullTextEncryption.marked` / `.removed`) until they are next applied.
   */
  private upgradeStorageSync(): void {
    if (!this.getMetaValue("org_id")) return;
    if (!this.dataEncryption.needsUpgradeSync() && this.getMetaValue(FULL_TEXT_MARKERS_META) !== null) return;
    this.ctx.storage.transactionSync(() => {
      const storedPlaintext = this.dataEncryption.needsUpgradeSync();
      this.upgradeFullTextFieldsSync(storedPlaintext ? "mark" : "remove");
      this.setMetaValue(FULL_TEXT_MARKERS_META, "1");
      this.dataEncryption.upgradeSync();
    });
  }

  /** Give the stored rules' unmarked full-text entries the marker, or remove them (see {@link upgradeStorageSync}). */
  private upgradeFullTextFieldsSync(how: "mark" | "remove"): void {
    const row = this.ctx.storage.sql
      .exec<{ bundle_json: string; version: number }>("SELECT bundle_json, version FROM _rules WHERE id = 1")
      .toArray()[0];
    if (!row) return;
    const stored = JSON.parse(row.bundle_json) as DatabaseRulesBundle;
    let next: DatabaseRulesBundle;
    let upgrade: FullTextUpgrade;
    if (how === "mark") {
      const { bundle, marked } = markFullTextFieldsUnencrypted(stored);
      if (marked.length === 0) return;
      next = bundle;
      upgrade = { marked };
    } else {
      const entries = stored.fullTextFields ?? [];
      const removed = entries.flatMap((spec, index) => (spec.unencrypted === true ? [] : [{ index, match: spec.match, fields: [...spec.fields] }]));
      if (removed.length === 0) return;
      next = { ...stored, fullTextFields: entries.filter((spec) => spec.unencrypted === true) };
      upgrade = { removed };
    }
    this.setMetaValue(FULL_TEXT_UPGRADE_META, JSON.stringify(upgrade));
    const version = row.version + 1;
    this.ctx.storage.sql.exec(
      "UPDATE _rules SET bundle_json = ?, version = ?, updated_at = ? WHERE id = 1",
      JSON.stringify(next),
      version,
      new Date().toISOString(),
    );
    this.setMetaValue("rules_version", String(version));
    this.cachedRules = null;
  }

  /**
   * In the transaction that moves a database that stored plaintext to encrypted storage: drop what
   * cannot be kept encrypted, and get what it stored re-encrypted (the index is rebuilt as keyed
   * hashes after).
   */
  private onDataEncryptionUpgradedSync(): void {
    // Scalar entries hold plain values, vector entries plain vectors, and full-text entries text
    // that may now be indexed only if allowlisted (`unencrypted: true`): every entry is deleted
    // in this transaction, whatever the database's size (IndexRebuild.resetSync). Queries scan,
    // and searches answer INDEX_REBUILDING, until the index is rebuilt as keyed hashes, sealed
    // vectors and allowlisted text; every entry written from now on (a write's, or the rebuild's)
    // is in that form, so an interrupted rebuild leaves none other.
    this.indexes.resetSync();
    // Rows and objects stored before are re-encrypted from the alarm (objects need async I/O).
    if (this.dataEncryption.pendingSync()) this.scheduleTaskSync("encrypt_data", Date.now());
    if (!this.dataEncryption.migratingSync()) this.scheduleTaskSync("reindex", Date.now());
  }

  /**
   * One bounded batch of re-encryption (alarm task): rows, then objects in asset storage. The index
   * is rebuilt as soon as every row is done. A failed batch (e.g. storage unavailable, the key
   * refused) throws: the alarm retries it with backoff and reports the error to the organization.
   */
  private async continueDataEncryption(): Promise<void> {
    const done = await this.dataEncryption.migrateBatch();
    if (!done) this.scheduleTaskSync("encrypt_data", Date.now());
    this.rebuildStaleIndexesSync();
    await this.reportDataEncryption(null);
  }

  /** Tell the organization how this database's re-encryption stands (best effort). */
  private async reportDataEncryption(lastError: string | null): Promise<void> {
    const meta = this.getMetaSync();
    if (!meta) return;
    try {
      await this.env.ORG_DO.getByName(doNames.org(meta.orgId)).reportDataEncryption({
        databaseId: meta.databaseId,
        ...this.dataEncryption.statusSync(),
        lastError,
      });
    } catch (err) {
      console.error("Could not report data encryption progress to the organization.", err);
    }
  }

  /* ----------------------------- Values sealed before data keys ----------------------------- */

  /** Schedule re-sealing values sealed before data keys existed, if any may be left. */
  private scheduleLegacyResealSync(): void {
    if (this.getMetaValue("org_id") && this.legacySecrets.pendingSync()) this.scheduleTaskSync("reseal_secrets", Date.now());
  }

  /** One batch of re-sealing (alarm task; a failure, e.g. the key provider refused, is retried by the alarm). */
  private async continueLegacyReseal(): Promise<void> {
    if (!(await this.legacySecrets.resealBatch())) this.scheduleTaskSync("reseal_secrets", Date.now());
  }

  /* ----------------------------- Entry points ----------------------------- */

  /**
   * Before every entry (see `defineEntryPoints` below): restart the object if a restore is armed
   * for its next session (nothing this session would do survives the restore), then make its data
   * keys usable (`null`, at no cost, while they are: a key is confirmed with the organization at
   * most once per `KEY_REVALIDATE_MS`, and only when an entry needs it, so an idle database is
   * never woken for it).
   */
  static prepareEntry(db: DatabaseDO): Promise<void> | null {
    if (db.restoreArmed) db.ctx.abort("Restarting to restore a checkpoint.");
    if (!db.getMetaValue("org_id")) return null;
    return db.keyring.prepareAll();
  }

  /** A LiveQuery frame that arrived while the data keys could not be made usable. */
  static refuseFrame(db: DatabaseDO, args: readonly unknown[], err: unknown): void {
    const [ws, message] = args as [WebSocket, string | ArrayBuffer];
    let subId: string | undefined;
    try {
      const frame = JSON.parse(typeof message === "string" ? message : new TextDecoder().decode(message)) as { subId?: unknown };
      if (typeof frame.subId === "string") subId = frame.subId;
    } catch {
      // Not JSON: the error has no subscription.
    }
    const error = toFlamingoError(err);
    db.sendWsFrame(ws, { op: "error", ...(subId ? { subId } : {}), code: error.code, message: error.message, hint: error.hint });
  }

  /** A socket closed while the data keys could not be made usable: forget it without reading its caller. */
  static forgetSocket(db: DatabaseDO, args: readonly unknown[]): void {
    db.cleanupSocket(args[0] as WebSocket, false);
  }

  /**
   * The alarm could not make the data keys usable: run the due tasks that need no key, push back
   * the others with the scheduler's backoff (which keeps the alarm armed for the next attempt), and
   * report the failure to the organization. It does not throw: the runtime gives up retrying a
   * failing alarm after a few attempts, and nothing would arm it again.
   */
  static async alarmWithoutKeys(db: DatabaseDO, err: unknown): Promise<void> {
    await db.tasks.runDue({ blocks: (kind) => DatabaseDO.taskKind(kind)?.needsKeys ?? false, error: err });
    if (db.dataEncryption.pendingSync()) await db.reportDataEncryption(errorForOrg(err));
  }

  /* ----------------------------- Scheduled tasks (the alarm) ----------------------------- */

  /**
   * Every kind of scheduled task the database runs from its alarm: what it does, and whether it
   * needs the data keys. When those cannot be loaded, the alarm still runs the tasks that need
   * none ({@link alarmWithoutKeys}).
   */
  private static readonly TASK_KINDS: Record<TaskKind, { needsKeys: boolean; run(db: DatabaseDO, now: number): unknown }> = {
    usage_flush: { needsKeys: false, run: (db, now) => db.continueUsageFlush(now) },
    idempotency_gc: { needsKeys: false, run: (db, now) => db.collectIdempotencySync(now) },
    asset_gc: { needsKeys: false, run: (db, now) => db.runAssetGc(now) },
    reindex: { needsKeys: true, run: (db) => db.rebuildStaleIndexesSync() },
    encrypt_data: { needsKeys: true, run: (db) => db.continueDataEncryption() },
    reseal_secrets: { needsKeys: true, run: (db) => db.continueLegacyReseal() },
  };

  private static taskKind(kind: string) {
    return Object.hasOwn(DatabaseDO.TASK_KINDS, kind) ? DatabaseDO.TASK_KINDS[kind as TaskKind] : null;
  }

  private scheduleTaskSync(kind: TaskKind, runAt: number): void {
    this.tasks.scheduleSync(kind, runAt);
  }

  override async alarm(): Promise<void> {
    // A deleted database has nothing to continue. `purgeAllData` clears its tasks; one deleted
    // before it did still holds them, and each would fail and be retried forever.
    if (!this.getMetaValue("org_id")) return this.tasks.clear();
    await this.tasks.runDue();
  }

  /** Run one scheduled task (see `ScheduledTasks`: throwing leaves it scheduled for a retry). */
  private async runTask(kind: string, now: number): Promise<void> {
    const task = DatabaseDO.taskKind(kind);
    if (!task) {
      console.error(`Unknown scheduled task '${kind}' dropped.`);
      return;
    }
    await task.run(this, now);
  }

  /** Send the next batch of usage to the organization (alarm task). */
  private async continueUsageFlush(now: number): Promise<void> {
    if ((await this.flushUsageOutbox()).flushed === USAGE_FLUSH_BATCH) this.scheduleTaskSync("usage_flush", now);
  }

  /** A scheduled task failed (it is retried with backoff): report what the organization shows. */
  private async onTaskFailed(kind: string, err: unknown): Promise<void> {
    if (kind === "encrypt_data") await this.reportDataEncryption(errorForOrg(err));
  }

  /** Delete expired idempotency entries, and come back when the next one expires. */
  private collectIdempotencySync(now: number): void {
    this.ctx.storage.sql.exec("DELETE FROM _idempotency WHERE expires_at <= ?", now);
    const next = this.ctx.storage.sql.exec<{ at: number | null }>("SELECT MIN(expires_at) AS at FROM _idempotency").one().at;
    if (next !== null) this.scheduleTaskSync("idempotency_gc", next);
  }

  /**
   * Asset GC (alarm task): remove files whose upload intent expired without a record committing
   * them (never referenced, so not restorable content), and orphaned files once the restore window
   * has passed since their last reference went (no restorable checkpoint references them then).
   *
   * Each file is claimed before anything of it is deleted: one transaction decides, at that moment,
   * which files are still collectable, removes their rows and queues their objects for deletion
   * (`claimCollectableAssetsSync`). Storage is only touched afterwards, from the durable queue. A
   * file a record references while GC waits on storage is no longer collectable when it is claimed,
   * and keeps its bytes; a record referencing a file once it is claimed is refused (its row is gone).
   */
  async runAssetGc(now = Date.now()): Promise<{ deletedAssets: number }> {
    // What earlier runs, re-encryption and aborted uploads left to storage.
    await this.objects.drainDeletes(now);
    const claimed = this.ctx.storage.transactionSync(() => this.claimCollectableAssetsSync(now));
    if (claimed > 0) await this.objects.drainDeletes(now);
    // A full batch: more may be collectable now.
    if (claimed === ASSET_GC_BATCH) this.scheduleTaskSync("asset_gc", now);
    // Come back when the next upload expires or the next orphan's retention ends.
    const next = this.ctx.storage.sql
      .exec<{ at: number | null }>(
        `SELECT MIN(at) AS at FROM (
           SELECT expires_at AS at FROM _assets WHERE status IN ('staging', 'staged_verified') AND expires_at IS NOT NULL
           UNION ALL
           SELECT orphan_since + ? AS at FROM _assets WHERE status = 'orphan' AND orphan_since IS NOT NULL
         )`,
        ASSET_ORPHAN_RETENTION_MS,
      )
      .one().at;
    if (next !== null) this.scheduleTaskSync("asset_gc", next);
    return { deletedAssets: claimed };
  }

  /**
   * Claim the files collectable at `now` (at most {@link ASSET_GC_BATCH}; call in a transaction):
   * remove their rows, and queue their objects for deletion (an unfinished upload's object through
   * its abort, which aborts the storage upload first). Returns how many were claimed.
   */
  private claimCollectableAssetsSync(now: number): number {
    const claimed = this.ctx.storage.sql
      .exec<{ id: string; object_key: string }>(
        `SELECT id, object_key FROM _assets
         WHERE (status IN ('staging', 'staged_verified') AND expires_at IS NOT NULL AND expires_at <= ?)
            OR (status = 'orphan' AND orphan_since IS NOT NULL AND orphan_since <= ?)
         LIMIT ?`,
        now,
        now - ASSET_ORPHAN_RETENTION_MS,
        ASSET_GC_BATCH,
      )
      .toArray();
    if (claimed.length === 0) return 0;
    const ids = claimed.map((a) => a.id);
    const deletedByUploads = this.objects.uploads.abortSync(ids);
    this.ctx.storage.sql.exec("DELETE FROM _assets WHERE id IN (SELECT value FROM json_each(?))", JSON.stringify(ids));
    for (const a of claimed) {
      if (!deletedByUploads.has(a.object_key)) this.objects.queueDeleteSync(a.object_key, now);
    }
    return claimed.length;
  }
}

defineEntryPoints(DatabaseDO, {
  onError: (db, method, args, err) => DatabaseDO.logFailedCall(db, method, args, err),
  prepare: (db) => DatabaseDO.prepareEntry(db),
  unprepared: KEYLESS_ENTRIES,
  onPrepareFailed: {
    fetch: (_db, _args, err) => jsonError(err),
    webSocketMessage: (db, args, err) => DatabaseDO.refuseFrame(db, args, err),
    webSocketClose: (db, args) => DatabaseDO.forgetSocket(db, args),
    webSocketError: (db, args) => DatabaseDO.forgetSocket(db, args),
    alarm: (db, _args, err) => DatabaseDO.alarmWithoutKeys(db, err),
  },
});

/**
 * Refuse a checkpoint older than the restore window: the platform no longer holds its bookmark, and
 * what must outlive a restorable checkpoint (an orphaned file's object, for one) is kept only that
 * long, so restoring it (as the local snapshot fallback could) would name objects deleted since.
 */
function assertWithinRestoreWindow(checkpointId: string, createdAt: string, now: number): void {
  if (now - Date.parse(createdAt) <= RESTORE_WINDOW_MS) return;
  throw new FlamingoError(
    "INVALID_QUERY",
    `Checkpoint '${checkpointId}' was taken on ${createdAt}, more than ${RESTORE_WINDOW_DAYS} days ago; databases can be rolled back ${RESTORE_WINDOW_DAYS} days at most.`,
    {
      details: { checkpointId, createdAt, restoreWindowDays: RESTORE_WINDOW_DAYS, reason: "checkpoint_expired" },
      hint: `Roll back to a checkpoint taken within the last ${RESTORE_WINDOW_DAYS} days, or write the documents you need back by hand.`,
    },
  );
}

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

/** A query the stale index (being rebuilt) would serve, which cannot be answered completely meanwhile. */
function indexRebuilding(scope: QueryScope, indexUsed: string): FlamingoError {
  return new FlamingoError("INDEX_REBUILDING", `The indexes of this database are being rebuilt; the query on ${scope.kind === "collection" ? `'${scope.collectionPath}'` : "this scope"} cannot be answered completely until they are.`, {
    details: { scope, indexUsed },
  });
}

/** Candidate SQL reads one row past the scan limit, to tell "exactly at the limit" from "over it". */
const SCAN_SQL_LIMIT = MAX_QUERY_SCAN_DOCUMENTS + 1;

/**
 * Reads the documents under a `_records` condition, refusing first if they exceed a scan limit;
 * with the stored bytes they count against `MAX_QUERY_SCAN_BYTES`.
 */
type ScanRecords = (
  condition: string,
  params: readonly SqlStorageValue[],
  indexUsed: string,
  rebuilding?: boolean,
) => { records: RecordEnvelope[]; bytesScanned: number };

/** A query's candidate documents, before `where` filtering, and how they were found. */
interface QueryCandidates {
  candidates: RecordEnvelope[];
  /** Relevance of each candidate of a full-text or vector query. */
  scoreByPath: Map<string, number>;
  indexUsed: string;
  /** The stored bytes the candidates counted against `MAX_QUERY_SCAN_BYTES`. */
  bytesScanned: number;
}

/** SQL restricting a table with `collection_path` / `collection_name` columns to a query scope. */
function scopeCondition(scope: QueryScope, pathColumn: string): { sql: string; params: SqlStorageValue[] } {
  switch (scope.kind) {
    case "collection":
      return { sql: "collection_path = ?", params: [scope.collectionPath] };
    case "group":
      return { sql: "collection_name = ?", params: [scope.collectionId] };
    case "subtree":
      return scope.prefix === "*"
        ? { sql: "1 = 1", params: [] }
        : {
            sql: `(${pathColumn} = ? OR (${pathColumn} >= ? AND ${pathColumn} < ?))`,
            params: [scope.prefix, ...subtreeRange(scope.prefix)],
          };
  }
}

/** SQL selecting a query's candidate `_records` rows, and how `explain` names it. */
function candidateRecordsCondition(
  scope: QueryScope,
  lookup: IndexLookup | null,
): { sql: string; params: SqlStorageValue[]; indexUsed: string } {
  if (lookup?.kind === "documentId" && scope.kind === "collection") {
    return {
      sql: "path = ? AND collection_path = ?",
      params: [`${scope.collectionPath}/${lookup.id}`, scope.collectionPath],
      indexUsed: "records_pk(id)",
    };
  }
  if (lookup?.kind === "field" && scope.kind !== "subtree") {
    const within = scopeCondition(scope, "record_path");
    // Every entry is a keyed hash, in `val_text`.
    const { valType, valText } = lookup.key;
    return {
      sql: `path IN (SELECT record_path FROM _index_entries
                     WHERE ${within.sql} AND field = ? AND val_type = ? AND val_text = ?)`,
      params: [...within.params, lookup.field, valType, valText],
      indexUsed: `${scope.kind === "group" ? "idx_entries_cg_field" : "idx_entries_col_field"}(${lookup.field})`,
    };
  }
  const within = scopeCondition(scope, "path");
  const indexUsed =
    scope.kind === "collection"
      ? "collection_scan"
      : scope.kind === "group"
        ? "idx_records_col_name"
        : scope.prefix === "*"
          ? "subtree_scan(*)"
          : "idx_records_path_prefix";
  return { ...within, indexUsed };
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
/** Stored form of a rules bundle: canonical source text plus index settings. */
function serializeRulesBundle(bundle: PreparedRulesBundle): string {
  return JSON.stringify({
    rules: bundle.source,
    indexes: bundle.indexes,
    indexedFields: bundle.indexedFields,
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
/**
 * An error as the organization may store it (`lastError` of a database's re-encryption): Flamingo's
 * own errors (e.g. the key provider refused) say what failed; any other error's message could quote
 * stored content (a parser's, say), so it is reported by its code only and logged here instead.
 */
function errorForOrg(err: unknown): string {
  const error = toFlamingoError(err);
  const ours = err instanceof FlamingoError || error.cause !== err;
  return ours ? error.message : `${error.code}: an unexpected error stopped the batch (it is retried).`;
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
