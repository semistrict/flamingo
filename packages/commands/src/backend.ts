import type {
  ActiveRulesBundle,
  Team,
  TriggerStatus,
  TeamDetails,
  TeamInput,
  TeamMember,
  TeamRole,
  ConnectionChange,
  AgentSessionInfo,
  ViewEdit,
  ViewElement,
  ViewLink,
  ViewInfo,
  ViewState,
  ViewTarget,
  AssetIntentResponse,
  AssetTextEdit,
  AuditLogQueryInput,
  AuditLogQueryResponse,
  AuthContext,
  BatchOperation,
  CheckpointRecord,
  CreateSiteInput,
  SiteBuildInfo,
  SiteBuildList,
  SiteFolder,
  SiteMeta,
  SiteSummary,
  InboxEvent,
  InboxEventKind,
  InboxNotifyInput,
  InboxQueryInput,
  InboxQueryResponse,
  InboxWatchInput,
  InboxWatchResponse,
  LogsQueryInput,
  LogsQueryResponse,
  LogsWatchInput,
  LogsWatchResponse,
  MemberSiteState,
  OrgMemberList,
  OrgOverview,
  OrgThemeInput,
  SitePreviewInput,
  SitePreviewResult,
  SubmittedSitePreview,
  QueryRequest,
  QueryResponse,
  RecordEnvelope,
  RecordsWatchRequest,
  RecordsWatchResponse,
  ResolvedOrgTheme,
  RulesTestInput,
  RulesTestResult,
  SecurityAuditReport,
  CodeExecuteResult,
  InstalledBinding,
  EnvEntryDescription,
  EnvEntryInfo,
  UsageReport,
  WorkspaceSummary,
} from "@flamingo/protocol";
import type { ServerFeature } from "./server-features.ts";

/** An asset stored in one step from inline bytes (`assets_write({ action: "upload", contentBase64 })`). */
export interface StagedAsset {
  assetId: string;
  status: "staged_verified";
  sizeBytes: number;
  sha256: string;
}

/** Author or resolver snapshot stamped by Flamingo on `flamingo:comments` records. */
export interface CommentAuthorSummary {
  id?: string;
  name?: string;
  handle?: string;
  type?: string;
  agentName?: string | null;
  isOwner?: boolean;
}

/** A single reply under `flamingo:comments/<threadId>/replies`. */
export interface CommentReplyItem {
  id: string;
  body: string;
  author: CommentAuthorSummary | null;
  reactions: Record<string, string[]>;
  createdAt: string;
  updatedAt: string;
}

/** A comment thread in `flamingo:comments` returned by `comments_manage`. */
export interface CommentThreadItem {
  id: string;
  /** The thread's site, in a list across sites. */
  site?: { id: string; name: string };
  route: string;
  url?: string | null;
  status: "open" | "resolved";
  body: string;
  anchor: Record<string, unknown> | null;
  author: CommentAuthorSummary | null;
  resolvedBy?: CommentAuthorSummary | null;
  resolvedAt?: string | null;
  replyCount: number;
  replies?: CommentReplyItem[];
  /** The caller's own replies, in a list of the caller's comments (`mine`). */
  myReplies?: Omit<CommentReplyItem, "reactions">[];
  reactions?: Record<string, string[]>;
  createdAt: string;
  updatedAt: string;
}

/** Which threads `comments_manage` lists: those of one site, or of every site the caller can see. */
export interface CommentsListInput {
  siteId?: string;
  action: "list";
  route?: string;
  status?: "open" | "resolved" | "all";
  mention?: string;
  /** Only threads the caller started or replied to. */
  mine?: boolean;
  limit?: number;
}

/** The threads that `comments_manage` lists, newest first. */
export interface CommentsListResult {
  action: "list";
  /** `null` in a list across sites, whose threads each name their `site`. */
  siteId: string | null;
  status: "open" | "resolved" | "all";
  route: string | null;
  mention: string | null;
  mine?: true;
  /** How many threads match, of which `threads` are the newest. */
  total: number;
  threads: CommentThreadItem[];
  /** A site has more comments than one list reads, so some may be missing. */
  truncated?: true;
  /** Sites whose comments could not be read, in a list across sites. */
  unavailable?: { site: { id: string; name: string }; code: string; message: string }[];
}

/** Input to `comments_manage` across list, get, create, reply, resolve, reopen, and delete actions. */
export type CommentsManageInput =
  | CommentsListInput
  | { siteId: string; action: "get"; threadId: string }
  | { siteId: string; action: "create"; route?: string; body: string; quote?: string }
  | { siteId: string; action: "reply"; threadId: string; body: string }
  | { siteId: string; action: "resolve"; threadId: string }
  | { siteId: string; action: "reopen"; threadId: string }
  | { siteId: string; action: "delete"; threadId: string; replyId?: string };

/** Output returned by `comments_manage`. */
export type CommentsManageResult =
  | CommentsListResult
  | { action: "get"; siteId: string; thread: CommentThreadItem }
  | { action: "create"; siteId: string; thread: CommentThreadItem; url: string | null }
  | { action: "reply"; siteId: string; threadId: string; reply: CommentReplyItem }
  | { action: "resolve"; siteId: string; thread: CommentThreadItem }
  | { action: "reopen"; siteId: string; thread: CommentThreadItem }
  | {
      action: "delete";
      siteId: string;
      deleted: true;
      threadId: string;
      replyId?: string;
      deletedChildren?: number;
    };

/**
 * What the runtime provides to run Flamingo commands: one method per operation, each acting as
 * the caller `auth`. The Cloudflare Worker implements it over its Durable Objects; a future
 * Node runtime implements the same interface.
 */
export interface FlamingoBackend {
  /** What this server has that some commands need: it offers no command that needs more. */
  readonly features: ReadonlySet<ServerFeature>;
  /** Refuse (`FORBIDDEN_SCOPE`) unless the caller has the organization `admin` role; `action` says what for. */
  assertOrgAdmin(auth: AuthContext, action: string): Promise<void>;
  orgOverview(auth: AuthContext): Promise<OrgOverview>;
  orgMembers(auth: AuthContext): Promise<OrgMemberList>;
  teamsList(auth: AuthContext): Promise<Team[]>;
  teamCreate(auth: AuthContext, input: TeamInput): Promise<Team>;
  team(auth: AuthContext, teamId: string): {
    get(): Promise<TeamDetails>;
    update(patch: Partial<TeamInput>): Promise<Team>;
    delete(): Promise<{ deleted: true; teamId: string }>;
    addMember(userId: string, role: TeamRole): Promise<TeamMember>;
    setMemberRole(userId: string, role: TeamRole): Promise<TeamMember>;
    removeMember(userId: string): Promise<{ removed: true; teamId: string; userId: string }>;
  };
  orgWorkspace(auth: AuthContext): Promise<WorkspaceSummary>;
  inboxQuery(auth: AuthContext, input: InboxQueryInput): Promise<InboxQueryResponse>;
  inboxWatch(auth: AuthContext, input: InboxWatchInput): Promise<InboxWatchResponse>;
  inboxNotify(auth: AuthContext, input: InboxNotifyInput): Promise<InboxEvent>;
  inboxMarkRead(
    auth: AuthContext,
    input: {
      eventId?: string;
      upToSeq?: number;
      all?: boolean;
      unread?: boolean;
      siteId?: string;
      kinds?: InboxEventKind[];
    },
  ): Promise<{ updated: number; unreadCount: number }>;
  inboxArchive(
    auth: AuthContext,
    input: {
      eventId?: string;
      archived?: boolean;
      allRead?: boolean;
      siteId?: string;
      kinds?: InboxEventKind[];
    },
  ): Promise<{ updated: number; unreadCount: number }>;
  workspaceSetStarred(
    auth: AuthContext,
    input: { siteId: string; starred: boolean },
  ): Promise<MemberSiteState>;
  workspaceSetMuted(
    auth: AuthContext,
    input: { siteId: string; muted: boolean },
  ): Promise<MemberSiteState>;
  orgAuditLog(auth: AuthContext, input: AuditLogQueryInput): Promise<AuditLogQueryResponse>;
  orgThemeGet(auth: AuthContext): Promise<ResolvedOrgTheme>;
  orgThemeSet(auth: AuthContext, input: { theme: OrgThemeInput | null }): Promise<ResolvedOrgTheme>;
  siteCreate(auth: AuthContext, input: CreateSiteInput): Promise<SiteMeta>;
  siteUpdate(
    auth: AuthContext,
    input: { siteId: string; name?: string; slug?: string },
  ): Promise<SiteMeta>;
  siteSummary(auth: AuthContext, input: { siteId: string }): Promise<SiteSummary>;
  siteAuditLog(
    auth: AuthContext,
    input: AuditLogQueryInput & { siteId: string },
  ): Promise<AuditLogQueryResponse>;
  logsQuery(auth: AuthContext, input: LogsQueryInput & { siteId: string }): Promise<LogsQueryResponse>;
  logsWatch(auth: AuthContext, input: LogsWatchInput & { siteId: string }): Promise<LogsWatchResponse>;
  siteMove(auth: AuthContext, input: { siteId: string; folderId: string | null }): Promise<SiteMeta>;
  siteMoveMany(
    auth: AuthContext,
    input: { siteIds: string[]; folderId: string | null },
  ): Promise<{ moved: SiteMeta[]; folderId: string | null }>;
  folderCreate(auth: AuthContext, input: { name: string }): Promise<SiteFolder>;
  folderRename(auth: AuthContext, input: { folderId: string; name: string }): Promise<SiteFolder>;
  folderDelete(auth: AuthContext, input: { folderId: string }): Promise<{ deleted: true; folderId: string }>;
  siteDelete(
    auth: AuthContext,
    input: { siteId: string; confirmSiteId: string },
  ): Promise<{ deleted: true; siteId: string }>;
  siteCheckpoint(auth: AuthContext, input: { siteId: string; label?: string }): Promise<CheckpointRecord>;
  siteRollback(
    auth: AuthContext,
    input: { siteId: string; checkpointId: string },
  ): Promise<{ restored: true; checkpointId: string; bookmark: string }>;
  siteGitStatus?(
    auth: AuthContext,
    input: { siteId: string },
  ): Promise<{
    orgId: string;
    siteId: string;
    gitUrl: string;
    head: string;
    refs: Array<{ name: string; oid: string }>;
    objectCount: number;
    deploy: {
      /** What the site serves, or its live build was made from. Null: not known, or nothing yet. */
      commit: string | null;
      /** The branch the site follows, serving its files or the build that was pushed with them; null while a build someone published by itself or chose is live, or is still to come. */
      ref: string | null;
      /** The live build; null while the site serves `commit` itself. */
      buildId: string | null;
      deployedAt: string;
      deployedBy: string | null;
    } | null;
  }>;
  siteBuilds?(auth: AuthContext, input: { siteId: string }): Promise<SiteBuildList>;
  /** Make a build that has been live before live again. */
  sitePublishBuild?(auth: AuthContext, input: { siteId: string; buildId: string }): Promise<SiteBuildInfo>;
  rulesGet(auth: AuthContext, input: { siteId: string }): Promise<ActiveRulesBundle>;
  rulesTest(auth: AuthContext, input: RulesTestInput & { siteId: string }): Promise<RulesTestResult>;
  rolesList(
    auth: AuthContext,
    input: { siteId: string },
  ): Promise<{ roles: Array<{ principalId: string; roles: string[] }> }>;
  rolesSet(
    auth: AuthContext,
    input: { siteId: string; principalId: string; roles: string[] },
  ): Promise<{ principalId: string; roles: string[] }>;
  securityAudit(auth: AuthContext, input: { siteId: string }): Promise<SecurityAuditReport>;
  recordsGet(auth: AuthContext, input: { siteId: string; path: string }): Promise<RecordEnvelope>;
  recordsQuery(auth: AuthContext, input: { siteId: string; query: QueryRequest }): Promise<QueryResponse>;
  recordsWatch(auth: AuthContext, input: { siteId: string; watch: RecordsWatchRequest }): Promise<RecordsWatchResponse>;
  recordsMutate(
    auth: AuthContext,
    input: { siteId: string; operations: BatchOperation[]; idempotencyKey?: string },
  ): Promise<{ results: unknown[] }>;
  views(auth: AuthContext, siteId: string): {
    open(route: string, name?: string, control?: boolean): Promise<ViewLink>;
    list(): Promise<ViewInfo[]>;
    current(name?: string): {
      read(): Promise<ViewState>;
      snapshot(): Promise<ViewState>;
      click(target: ViewElement): Promise<ViewState>;
      evaluate(expression: string, timeoutMs: number, ref?: string): Promise<ViewState>;
      edit(change: ViewEdit): Promise<ViewState>;
      point(target: ViewTarget): Promise<ViewState>;
    };
  };
  agentSessions(auth: AuthContext, siteId: string): Promise<AgentSessionInfo[]>;
  thread(auth: AuthContext, siteId: string): {
    start(name?: string): Promise<AgentSessionInfo>;
    status(): Promise<AgentSessionInfo | null>;
    end(): Promise<{ ended: boolean }>;
  };
  assetsUpload(
    auth: AuthContext,
    input: {
      siteId: string;
      filename: string;
      mimeType: string;
      sizeBytes?: number;
      contentBase64?: string;
      contentText?: string;
    },
  ): Promise<StagedAsset | AssetIntentResponse>;
  assetsReadText(
    auth: AuthContext,
    input: {
      siteId: string;
      path: string;
      field: string;
      startLine?: number;
      endLine?: number;
      query?: string;
      caseSensitive?: boolean;
    },
  ): Promise<unknown>;
  assetsEdit(
    auth: AuthContext,
    input: {
      siteId: string;
      path: string;
      field: string;
      edits: AssetTextEdit[];
      ifVersion?: number;
    },
  ): Promise<unknown>;
  usageReport(auth: AuthContext, input: { siteId?: string }): Promise<UsageReport>;
  orgConnections(auth: AuthContext): Promise<{ url: string }>;
  connectionsCatalog(auth: AuthContext): Promise<unknown>;
  connectionsInspect(auth: AuthContext, section: "overview" | "members"): Promise<unknown>;
  connectionsManage(auth: AuthContext, input: ConnectionChange): Promise<unknown>;
  connectionsConnect(auth: AuthContext, input: { siteId: string; api: string }): Promise<{ url: string }>;
  apisList(auth: AuthContext, input: { siteId: string }): Promise<unknown>;
  apisFetch(
    auth: AuthContext,
    input: { siteId: string; api?: string; url: string; method: string; headers?: Record<string, string>; body?: string },
  ): Promise<unknown>;
  /** Run `code` (`export default async function (env) { ... }`) against the site's database as the caller. */
  codeExecute(auth: AuthContext, input: { siteId: string; code: string }): Promise<CodeExecuteResult>;
  /** What `env` holds for the caller, or one entry of it in full (TypeScript declarations included). */
  codeDescribe(auth: AuthContext, input: { siteId: string; name?: string }): Promise<EnvEntryInfo[] | EnvEntryDescription>;
  /** Every installed binding's definition (read-only from Git). */
  bindingsList(auth: AuthContext, input: { siteId: string }): Promise<{ bindings: InstalledBinding[] }>;
  /** What calls bindings when documents are written or a time comes, and how it is doing (owners). */
  triggersList(auth: AuthContext, input: { siteId: string }): Promise<{ triggers: TriggerStatus[] }>;
  /** One stored binding's definition and source (read-only from Git). */
  bindingsGet(auth: AuthContext, input: { siteId: string; name: string }): Promise<unknown>;
  secretsRequest(
    auth: AuthContext,
    input: { siteId: string; path: string; field: string; label?: string },
  ): Promise<unknown>;
  commentsManage(auth: AuthContext, input: CommentsManageInput): Promise<CommentsManageResult>;
  sitePreview(auth: AuthContext, input: SitePreviewInput): Promise<SitePreviewResult>;
  /** Show a screenshot the caller took (a PNG) as the site's preview image in the Console. */
  siteSetPreview(auth: AuthContext, input: { siteId: string; contentBase64: string }): Promise<SubmittedSitePreview>;
  docsGet(slug: string): Promise<{ slug: string; markdown: string }>;
}
