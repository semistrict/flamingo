import type {
  ActiveRulesBundle,
  AuditActor,
  AuditLogQueryInput,
  AuditLogQueryResponse,
  SiteSummary,
  SiteTemplateInfo,
  SiteTemplateInput,
  AgentSessionRecord,
  AssetIntentRequest,
  AssetIntentResponse,
  AuthContext,
  BatchOperation,
  CloneSiteInput,
  CreateSiteInput,
  CreateSessionInput,
  SiteCopyResult,
  EditRecordAssetInput,
  EditRecordAssetResult,
  IdentityValue,
  OrgDefaultSiteAccess,
  QueryRequest,
  QueryRequestInput,
  QueryResponse,
  ReadRecordAssetInput,
  ReadRecordAssetResult,
  RulesTestInput,
  RulesTestResult,
  RecordEnvelope,
  SecurityAuditReport,
  UsageReport,
} from "./types.ts";
import type { CommentsDatabaseRpcApi, SiteDatabaseRpcApi } from "./site.ts";
import type { LogsQueryInput, LogsQueryResponse, LogsWatchInput, LogsWatchResponse } from "./logs.ts";
import type { EnvInfo } from "./code.ts";

export interface SiteFolder {
  id: string;
  orgId: string;
  name: string;
  createdAt: string;
  roleCount?: number;
}

export interface SiteMeta {
  id: string;
  orgId: string;
  name: string;
  /** Unique per-org DNS-safe URL slug (e.g. `"issue-tracker"`). */
  slug?: string | null;
  ownerId: string | null;
  folderId?: string | null;
  createdAt: string;
  /** ISO timestamp of the latest recorded edit to this site (records, git deploys, rules, rename, etc.). */
  updatedAt?: string | null;
  /** Actor who most recently edited this site, when known. */
  lastEditedBy?: AuditActor | null;
  /** Short human-readable summary of the latest edit (e.g. "Deployed site", "Updated tasks"). */
  lastEditSummary?: string | null;
  /** Whether this site currently serves deployed HTML files. */
  hasSite?: boolean;
  /** Primary entry route for the hosted site (typically `"/"`), or `null` when `hasSite` is false. */
  siteRoute?: string | null;
  /** Canonical short hosted site URL (e.g. `https://<org>.<base>/<slug>/` or `/s/<org>/<slug>/`), or `null` when unavailable. */
  siteUrl?: string | null;
  /** ISO timestamp of the latest site deploy modification, or `null` when `hasSite` is false. */
  siteUpdatedAt?: string | null;
  /** Version token combining the site's current revision and org theme version for preview caching. */
  sitePreviewVersion?: string | null;
  /** Whether an up-to-date rendered site preview image is already cached for `sitePreviewVersion`. */
  sitePreviewCached?: boolean;
}

/** A clone and what was copied into it (`null` when its `id` already existed: a retry copies nothing). */
export interface ClonedSite {
  site: SiteMeta;
  copied: SiteCopyResult | null;
  /** The clone lacks documents of its source that its owner could not read (also said on a retry). */
  partial: boolean;
}

/**
 * A site shown inside another app, as the viewer that app vouches for. Only Flamingo's own shell
 * around the site holds this; the site gets no more than its `database()`.
 */
export interface EmbeddedSiteRpcApi {
  database(): Promise<SiteDatabaseRpcApi>;
  /** Go on with the same viewer's next credential, here and in every capability got from here. */
  renew(credential: string): Promise<void>;
}

export interface OrgOverview {
  orgId: string;
  name: string;
  /** Organization's DNS-safe URL slug (synced from Bouncer), when known. */
  orgSlug?: string | null;
  /** Normalized base host for org-subdomain site URLs (e.g. `"flamingo.semistrict.com"`), when configured. */
  siteSubdomainBase?: string | null;
  plan: string;
  defaultSiteAccess?: OrgDefaultSiteAccess;
  /** True while this organization is an unclaimed temporary workspace. */
  temporary?: boolean;
  /** ISO 8601 timestamp when an unclaimed temporary workspace expires. */
  temporaryExpiresAt?: string | null;
  sites: SiteMeta[];
  folders: SiteFolder[];
  agents: Array<{
    id: string;
    name: string;
    kind: "coding" | "runtime";
    scopes: string[];
    publicKeyJwk?: Record<string, unknown>;
  }>;
  oidcProviders: Array<{ id: string; issuer: string }>;
  quota: UsageReport["quota"];
  /** Current in-memory `OrgDO` event hub sequence cursor for gap-free live watching after SSR. */
  eventsSeq?: number;
  /** Current in-memory `OrgDO` event hub epoch paired with `eventsSeq`. */
  eventsEpoch?: string;
}

export interface OrgMember {
  userId: string;
  displayName: string | null;
  email: string | null;
  roles: string[];
  /** `active`, or what else the sign-in provider calls the membership. */
  status: string;
}

export interface OrgMemberList {
  count: number;
  /**
   * `directory`: everyone the sign-in provider lists as a member. `sign_ins`: the provider gives
   * Flamingo no list, so only those who have signed in to Flamingo so far.
   */
  source: "directory" | "sign_ins";
  members: OrgMember[];
}

export interface CheckpointRecord {
  checkpointId: string;
  bookmark: string;
  label?: string;
  createdAt: string;
}

/**
 * Capability granted only to principals holding the site-scoped `owner` role
 * (the user who created the site, or anyone they granted `owner`), or the org's admins.
 */
export interface SiteAdminRpcApi {
  rulesGet(): Promise<ActiveRulesBundle>;
  rulesTest(input: RulesTestInput): Promise<RulesTestResult>;
  securityAudit(): Promise<SecurityAuditReport>;
  /** Team principals accept a stable tm_ ID or team:<slug>. Responses always use IDs. */
  setRole(principalId: string, roles: string[]): Promise<{ principalId: string; roles: string[] }>;
  listRoles(): Promise<Array<{ principalId: string; roles: string[] }>>;
  checkpoint(label?: string): Promise<CheckpointRecord>;
  rollback(checkpointId: string): Promise<{ restored: true; checkpointId: string; bookmark: string }>;
  auditLog(input?: AuditLogQueryInput): Promise<AuditLogQueryResponse>;
  /** This site's log of console output, failed requests and outside API failures, newest first. */
  logs(input?: LogsQueryInput): Promise<LogsQueryResponse>;
  /** Follow the log: entries after `afterSeq`, waiting up to `timeoutMs` for one. */
  watchLogs(input?: LogsWatchInput): Promise<LogsWatchResponse>;
}

/** Capability scoped to a single Site for the authenticated caller. */
export interface SiteRpcApi {
  get(path: string): Promise<RecordEnvelope | null>;
  create(
    collection: string,
    data: Record<string, unknown>,
    opts?: { id?: string; idempotencyKey?: string; clientMutationId?: string },
  ): Promise<RecordEnvelope>;
  update(
    path: string,
    patch: Record<string, unknown>,
    opts?: { ifVersion?: number; idempotencyKey?: string; clientMutationId?: string },
  ): Promise<RecordEnvelope>;
  delete(
    path: string,
    opts?: { ifVersion?: number; idempotencyKey?: string; clientMutationId?: string },
  ): Promise<{ deleted: true; path: string; commitSeq?: number }>;
  query(req: QueryRequestInput): Promise<QueryResponse>;
  batch(
    operations: BatchOperation[],
    opts?: { idempotencyKey?: string; clientMutationId?: string },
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
      siteId: string;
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
  admin(): Promise<SiteAdminRpcApi>;
  /**
   * What this connection's `env` holds: the caller (`env.CALLER`), and the stored bindings
   * (`flamingo:bindings`) `allow invoke` admits it to (`env.<NAME>`). `env.DB` is this capability.
   */
  env(): Promise<EnvInfo>;
  /**
   * `env.<NAME>`: binding `name`'s instance for this connection, started on first use and shared
   * by every call for it, until this capability is released (the connection ends). A capability:
   * call its methods, and those of the objects they return, directly (pipelined). The binding is
   * trusted server code: it decides what the caller may do.
   */
  binding(name: string): Promise<unknown>;
}

/** Capability scoped to an OrgDO after authenticating with an OIDC JWT, OAuth 2.1 token, or API key. */
export interface OrgRpcApi {
  overview(): Promise<OrgOverview>;
  /** Create a new isolated site in this organization. */
  createSite(input: CreateSiteInput): Promise<SiteMeta>;
  deleteSite(input: {
    siteId: string;
    confirmSiteId: string;
  }): Promise<{ deleted: true; siteId: string }>;
  renameSite(input: { siteId: string; name: string }): Promise<SiteMeta>;
  siteSummary(input: { siteId: string }): Promise<SiteSummary>;
  createFolder(input: { name: string }): Promise<SiteFolder>;
  renameFolder(input: { folderId: string; name: string }): Promise<SiteFolder>;
  deleteFolder(input: { folderId: string }): Promise<{ deleted: true; folderId: string }>;
  moveSite(input: { siteId: string; folderId: string | null }): Promise<SiteMeta>;
  moveSites(input: {
    siteIds: string[];
    folderId: string | null;
  }): Promise<{ moved: SiteMeta[]; folderId: string | null }>;
  auditLog(input?: AuditLogQueryInput): Promise<AuditLogQueryResponse>;
  usageReport(input?: { siteId?: string }): Promise<UsageReport>;
  site(siteId: string, opts?: { sessionId?: string }): Promise<SiteRpcApi>;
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
  site(input: { orgId: string; siteId: string; enforceRules?: boolean }): Promise<SiteDatabaseRpcApi>;
  /**
   * A hosted site inside another app, as the viewer `credential` stands for (never the
   * browser session: its frame may be on any site).
   */
  embeddedSite(input: { orgId: string; siteId: string; credential: string }): Promise<EmbeddedSiteRpcApi>;
  /**
   * An attenuated database capability minted for the built-in Shell Comments UI.
   * Scoped strictly to `flamingo:comments` (and its `replies`/`reactions` subcollections) plus `actors()`,
   * and stamped with `request.auth.token.flamingo.surface == "comments"`.
   */
  comments(input: {
    orgId: string;
    siteId: string;
  }): Promise<CommentsDatabaseRpcApi>;
}
