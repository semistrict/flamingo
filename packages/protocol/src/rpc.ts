import type {
  ActiveRulesBundle,
  AuditLogQueryInput,
  AuditLogQueryResponse,
  DatabaseSummary,
  DatabaseTemplateInfo,
  DatabaseTemplateInput,
  AgentSessionRecord,
  AssetIntentRequest,
  AssetIntentResponse,
  AuthContext,
  BatchOperation,
  CloneDatabaseInput,
  CreateDatabaseInput,
  CreateSessionInput,
  DatabaseAgentInfo,
  DatabaseCopyResult,
  DatabaseRulesBundle,
  EditRecordAssetInput,
  EditRecordAssetResult,
  IdentityValue,
  QueryRequest,
  QueryResponse,
  ReadRecordAssetInput,
  ReadRecordAssetResult,
  RulesApplyResult,
  RulesPlanResult,
  RulesTestInput,
  RulesTestResult,
  RecordEnvelope,
  SecurityAuditReport,
  UsageReport,
} from "./types.ts";
import type { SiteDatabaseRpcApi } from "./site.ts";
import type { LogsQueryInput, LogsQueryResponse, LogsWatchInput, LogsWatchResponse } from "./logs.ts";
import type { ExtensionDatabaseRpcApi, InstalledExtensionRecord } from "./extensions.ts";
import type { ToolCallResult, ToolInfo } from "./tools.ts";

export interface DatabaseFolder {
  id: string;
  orgId: string;
  name: string;
  createdAt: string;
}

export interface DatabaseMeta {
  id: string;
  orgId: string;
  name: string;
  ownerId: string | null;
  folderId?: string | null;
  createdAt: string;
  /** Whether this database currently publishes at least one HTML page in `flamingo:pages`. */
  hasSite?: boolean;
  /** Primary entry route for the hosted site (typically `"/"`), or `null` when `hasSite` is false. */
  siteRoute?: string | null;
  /** ISO timestamp of the latest `flamingo:pages` modification, or `null` when `hasSite` is false. */
  siteUpdatedAt?: string | null;
  /** Version token combining the site's current page revision and org theme version for preview caching. */
  sitePreviewVersion?: string | null;
  /** Whether an up-to-date rendered site preview image is already cached for `sitePreviewVersion`. */
  sitePreviewCached?: boolean;
}

/** A clone and what was copied into it (`null` when its `id` already existed: a retry copies nothing). */
export interface ClonedDatabase {
  database: DatabaseMeta;
  copied: DatabaseCopyResult | null;
}

export interface OrgOverview {
  orgId: string;
  name: string;
  plan: string;
  databases: DatabaseMeta[];
  folders: DatabaseFolder[];
  agents: Array<{
    id: string;
    name: string;
    kind: "coding" | "runtime";
    scopes: string[];
    publicKeyJwk?: Record<string, unknown>;
  }>;
  oidcProviders: Array<{ id: string; issuer: string }>;
  quota: UsageReport["quota"];
}

export interface CheckpointRecord {
  checkpointId: string;
  bookmark: string;
  label?: string;
  createdAt: string;
}

/**
 * Capability granted only to principals holding the database-scoped `owner` or `developer` role
 * (e.g. the user who created the database, or anyone they granted `developer`).
 */
export interface DatabaseAdminRpcApi {
  rulesGet(): Promise<ActiveRulesBundle>;
  rulesPlan(bundle: DatabaseRulesBundle): Promise<RulesPlanResult>;
  rulesApply(bundle: DatabaseRulesBundle, opts?: { idempotencyKey?: string }): Promise<RulesApplyResult>;
  rulesTest(input: RulesTestInput): Promise<RulesTestResult>;
  securityAudit(): Promise<SecurityAuditReport>;
  /** This database's template settings, or `null` if it is not a template. */
  templateGet(): Promise<DatabaseTemplateInfo | null>;
  /** Mark this database as an organization template (`null` stops it being one). */
  templateSet(template: DatabaseTemplateInput | null): Promise<DatabaseTemplateInfo | null>;
  setRole(principalId: string, roles: string[]): Promise<{ principalId: string; roles: string[] }>;
  listRoles(): Promise<Array<{ principalId: string; roles: string[] }>>;
  checkpoint(label?: string): Promise<CheckpointRecord>;
  rollback(checkpointId: string): Promise<{ restored: true; checkpointId: string; bookmark: string }>;
  listExtensions(): Promise<{ extensions: InstalledExtensionRecord[]; agents: DatabaseAgentInfo[] }>;
  removeExtension(extensionId: string): Promise<{ removed: boolean; extensionId: string }>;
  auditLog(input?: AuditLogQueryInput): Promise<AuditLogQueryResponse>;
  /** This database's log of page console output, failed requests and outside API failures, newest first. */
  logs(input?: LogsQueryInput): Promise<LogsQueryResponse>;
  /** Follow the log: entries after `afterSeq`, waiting up to `timeoutMs` for one. */
  watchLogs(input?: LogsWatchInput): Promise<LogsWatchResponse>;
}

/** Capability scoped to a single DatabaseDO for the authenticated caller. */
export interface DatabaseRpcApi {
  get(path: string): Promise<RecordEnvelope | null>;
  create(
    collection: string,
    data: Record<string, unknown>,
    opts?: { id?: string; idempotencyKey?: string; ignoreHtmlErrors?: boolean; clientMutationId?: string },
  ): Promise<RecordEnvelope>;
  update(
    path: string,
    patch: Record<string, unknown>,
    opts?: { ifVersion?: number; idempotencyKey?: string; ignoreHtmlErrors?: boolean; clientMutationId?: string },
  ): Promise<RecordEnvelope>;
  delete(
    path: string,
    opts?: { ifVersion?: number; idempotencyKey?: string; clientMutationId?: string },
  ): Promise<{ deleted: true; path: string; commitSeq?: number }>;
  query(req: QueryRequest): Promise<QueryResponse>;
  batch(
    operations: BatchOperation[],
    opts?: { idempotencyKey?: string; ignoreHtmlErrors?: boolean; clientMutationId?: string },
  ): Promise<{ results: unknown[]; commitSeq?: number }>;
  createAssetIntent(req: AssetIntentRequest): Promise<AssetIntentResponse>;
  readAssetText(input: ReadRecordAssetInput): Promise<ReadRecordAssetResult>;
  editAsset(input: EditRecordAssetInput): Promise<EditRecordAssetResult>;
  createSession(input: CreateSessionInput): Promise<AgentSessionRecord>;
  getSession(sessionId: string): Promise<AgentSessionRecord>;
  addSessionParticipant(sessionId: string, participantId: string): Promise<AgentSessionRecord>;
  removeSessionParticipant(sessionId: string, participantId: string): Promise<AgentSessionRecord>;
  closeSession(sessionId: string): Promise<AgentSessionRecord>;
  verifyIdentity(
    identity: IdentityValue,
    expected?: { path?: string; field?: string },
  ): Promise<{
    valid: boolean;
    reason?: string;
    payload?: {
      orgId: string;
      databaseId: string;
      recordPath: string;
      fieldPath: string;
      sessionId: string | null;
      agentId: string | null;
      actorId: string | null;
      actorType: string;
      participants: string[];
      issuedAt: string;
    };
  }>;
  /** The tools (`flamingo:tools`) this caller may call, by `allow invoke`. */
  listTools(): Promise<ToolInfo[]>;
  /** Call a tool as this caller; resolves with its result (and, for owners/developers, its console output). */
  callTool(name: string, input?: Record<string, unknown>): Promise<ToolCallResult>;
  admin(): Promise<DatabaseAdminRpcApi>;
}

/** Capability scoped to an OrgDO after authenticating with an OIDC JWT, OAuth 2.1 token, or API key. */
export interface OrgRpcApi {
  overview(): Promise<OrgOverview>;
  /** Create a database, optionally copying a template's rules, settings, documents and assets into it. */
  createDatabase(input: CreateDatabaseInput): Promise<DatabaseMeta>;
  /** Copy a database you develop into a new one in this organization (see `CloneDatabaseInput`). */
  cloneDatabase(input: CloneDatabaseInput): Promise<ClonedDatabase>;
  /** Templates this caller can instantiate: its organization's templates plus featured public ones. */
  listTemplates(): Promise<DatabaseTemplateInfo[]>;
  deleteDatabase(input: {
    databaseId: string;
    confirmDatabaseId: string;
  }): Promise<{ deleted: true; databaseId: string }>;
  renameDatabase(input: { databaseId: string; name: string }): Promise<DatabaseMeta>;
  databaseSummary(input: { databaseId: string }): Promise<DatabaseSummary>;
  createFolder(input: { name: string }): Promise<DatabaseFolder>;
  renameFolder(input: { folderId: string; name: string }): Promise<DatabaseFolder>;
  deleteFolder(input: { folderId: string }): Promise<{ deleted: true; folderId: string }>;
  moveDatabase(input: { databaseId: string; folderId: string | null }): Promise<DatabaseMeta>;
  moveDatabases(input: {
    databaseIds: string[];
    folderId: string | null;
  }): Promise<{ moved: DatabaseMeta[]; folderId: string | null }>;
  auditLog(input?: AuditLogQueryInput): Promise<AuditLogQueryResponse>;
  usageReport(input?: { databaseId?: string }): Promise<UsageReport>;
  database(databaseId: string, opts?: { sessionId?: string }): Promise<DatabaseRpcApi>;
}

/** Unauthenticated Cap'n Web root entrypoint exposed at `/rpc` (HTTP batch & WebSocket). */
export interface FlamingoRpcRootApi {
  authenticate(input: {
    orgId: string;
    token: string;
    sessionId?: string;
  }): Promise<OrgRpcApi>;
  /**
   * A hosted site's database as its viewer sees it: requires a signed-in member of the site's
   * organization (via same-origin browser session or preview cookie). Data-plane only (see `SiteDatabaseRpcApi`).
   */
  site(input: { orgId: string; databaseId: string; enforceRules?: boolean }): Promise<SiteDatabaseRpcApi>;
  /**
   * An attenuated database capability minted for a mounted site extension.
   * Scoped to `ext:<extensionId>/*` (plus read-only app data if `db:read` is granted)
   * and stamped with `request.auth.token.flamingo.extension = extensionId`.
   */
  extension(input: {
    orgId: string;
    databaseId: string;
    extensionId: string;
  }): Promise<ExtensionDatabaseRpcApi>;
}
