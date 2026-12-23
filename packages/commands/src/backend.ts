import type {
  ActiveRulesBundle,
  Team,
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
  BrowserClickInput,
  BrowserCloseResult,
  BrowserConsoleMessagesInput,
  BrowserConsoleResult,
  BrowserDialogResult,
  BrowserDragInput,
  BrowserEvaluateInput,
  BrowserEvaluateResult,
  BrowserFileUploadInput,
  BrowserFillFormInput,
  BrowserHandleDialogInput,
  BrowserHoverInput,
  BrowserMouseClickInput,
  BrowserMouseDragInput,
  BrowserMouseMoveInput,
  BrowserNavigateInput,
  BrowserNetworkRequestsInput,
  BrowserNetworkResult,
  BrowserPressKeyInput,
  BrowserResizeInput,
  BrowserScreenshotResult,
  BrowserSelectOptionInput,
  BrowserSessionInput,
  BrowserSetRoleInput,
  BrowserSnapshotInput,
  BrowserSnapshotResult,
  BrowserTabsInput,
  BrowserTabsResult,
  BrowserTakeScreenshotInput,
  BrowserTypeInput,
  BrowserWaitForInput,
  CheckpointRecord,
  CloneDatabaseInput,
  ClonedDatabase,
  CreateDatabaseInput,
  DatabaseFolder,
  DatabaseMeta,
  DatabaseRulesBundle,
  DatabaseSummary,
  DatabaseTemplateInfo,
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
  MemberDatabaseState,
  OrgOverview,
  OrgThemeInput,
  PageApi,
  PagePreviewInput,
  PagePreviewResult,
  PageThemeMode,
  QueryRequest,
  QueryResponse,
  RecordEnvelope,
  RecordsWatchRequest,
  RecordsWatchResponse,
  ResolvedOrgTheme,
  RulesApplyResult,
  RulesPlanResult,
  RulesTestInput,
  RulesTestResult,
  SecurityAuditReport,
  BindingDefinitionInput,
  CodeExecuteResult,
  InstalledBinding,
  EnvEntryDescription,
  EnvEntryInfo,
  UsageReport,
  WorkspaceSummary,
} from "@flamingo/protocol";

/** An asset stored in one step from inline bytes (`assets_write({ action: "upload", contentBase64 })`). */
export interface StagedAsset {
  assetId: string;
  status: "staged_verified";
  sizeBytes: number;
  sha256: string;
}

/** A hosted page record in `flamingo:pages` returned by `pages_manage`. */
export interface PageManageItem {
  id: string;
  route: string;
  title?: string;
  slug?: string;
  aliases?: string[];
  url?: string | null;
  contentType: string;
  storage: "inline" | "asset";
  sizeBytes: number | null;
  assetId?: string;
  spaFallback: boolean;
  hideChrome: boolean;
  theme: PageThemeMode;
  cacheControl?: string;
  version: number;
  updatedAt: string;
  body?: string;
}

/** Input to `pages_manage` across list, get, create, update, and delete actions. */
export type PagesManageInput =
  | { databaseId: string; action: "list" }
  | { databaseId: string; action: "get"; id?: string; route?: string; slug?: string }
  | {
      databaseId: string;
      action: "create";
      id?: string;
      title?: string;
      slug?: string;
      route?: string;
      body?: string;
      assetId?: string;
      contentType?: string;
      cacheControl?: string;
      spaFallback?: boolean;
      hideChrome?: boolean;
      theme?: PageThemeMode;
      ignoreHtmlErrors?: boolean;
    }
  | {
      databaseId: string;
      action: "update";
      id?: string;
      targetRoute?: string;
      targetSlug?: string;
      title?: string | null;
      slug?: string | null;
      route?: string;
      body?: string;
      assetId?: string;
      contentType?: string;
      cacheControl?: string;
      spaFallback?: boolean;
      hideChrome?: boolean;
      theme?: PageThemeMode;
      ifVersion?: number;
      ignoreHtmlErrors?: boolean;
    }
  | { databaseId: string; action: "delete"; id?: string; route?: string; slug?: string };

/** Output returned by `pages_manage`. */
export type PagesManageResult =
  | { action: "list"; databaseId: string; siteUrl: string | null; pages: PageManageItem[] }
  | { action: "get"; databaseId: string; page: PageManageItem; url: string | null }
  | { action: "create"; databaseId: string; page: PageManageItem; url: string | null }
  | { action: "update"; databaseId: string; page: PageManageItem; url: string | null }
  | { action: "delete"; databaseId: string; deleted: true; id: string; route: string };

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
  reactions?: Record<string, string[]>;
  createdAt: string;
  updatedAt: string;
}

/** Input to `comments_manage` across list, get, create, reply, resolve, reopen, and delete actions. */
export type CommentsManageInput =
  | {
      databaseId: string;
      action: "list";
      route?: string;
      status?: "open" | "resolved" | "all";
      mention?: string;
      limit?: number;
    }
  | { databaseId: string; action: "get"; threadId: string }
  | { databaseId: string; action: "create"; route?: string; body: string; quote?: string }
  | { databaseId: string; action: "reply"; threadId: string; body: string }
  | { databaseId: string; action: "resolve"; threadId: string }
  | { databaseId: string; action: "reopen"; threadId: string }
  | { databaseId: string; action: "delete"; threadId: string; replyId?: string };

/** Output returned by `comments_manage`. */
export type CommentsManageResult =
  | {
      action: "list";
      databaseId: string;
      status: "open" | "resolved" | "all";
      route: string | null;
      mention: string | null;
      total: number;
      threads: CommentThreadItem[];
    }
  | { action: "get"; databaseId: string; thread: CommentThreadItem }
  | { action: "create"; databaseId: string; thread: CommentThreadItem; url: string | null }
  | { action: "reply"; databaseId: string; threadId: string; reply: CommentReplyItem }
  | { action: "resolve"; databaseId: string; thread: CommentThreadItem }
  | { action: "reopen"; databaseId: string; thread: CommentThreadItem }
  | {
      action: "delete";
      databaseId: string;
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
  /** Refuse (`FORBIDDEN_SCOPE`) unless the caller has the organization `admin` role; `action` says what for. */
  assertOrgAdmin(auth: AuthContext, action: string): Promise<void>;
  orgOverview(auth: AuthContext): Promise<OrgOverview>;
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
      databaseId?: string;
      kinds?: InboxEventKind[];
    },
  ): Promise<{ updated: number; unreadCount: number }>;
  inboxArchive(
    auth: AuthContext,
    input: {
      eventId?: string;
      archived?: boolean;
      allRead?: boolean;
      databaseId?: string;
      kinds?: InboxEventKind[];
    },
  ): Promise<{ updated: number; unreadCount: number }>;
  workspaceSetStarred(
    auth: AuthContext,
    input: { databaseId: string; starred: boolean },
  ): Promise<MemberDatabaseState>;
  workspaceSetMuted(
    auth: AuthContext,
    input: { databaseId: string; muted: boolean },
  ): Promise<MemberDatabaseState>;
  orgAuditLog(auth: AuthContext, input: AuditLogQueryInput): Promise<AuditLogQueryResponse>;
  orgThemeGet(auth: AuthContext): Promise<ResolvedOrgTheme>;
  orgThemeSet(auth: AuthContext, input: { theme: OrgThemeInput | null }): Promise<ResolvedOrgTheme>;
  databaseCreate(auth: AuthContext, input: CreateDatabaseInput): Promise<DatabaseMeta>;
  databaseClone(auth: AuthContext, input: CloneDatabaseInput): Promise<ClonedDatabase>;
  databaseRename(auth: AuthContext, input: { databaseId: string; name: string }): Promise<DatabaseMeta>;
  databaseSetSlug(auth: AuthContext, input: { databaseId: string; slug: string }): Promise<DatabaseMeta>;
  databaseUpdate?(
    auth: AuthContext,
    input: { databaseId: string; name?: string; slug?: string },
  ): Promise<DatabaseMeta>;
  databaseSummary(auth: AuthContext, input: { databaseId: string }): Promise<DatabaseSummary>;
  databaseAuditLog(
    auth: AuthContext,
    input: AuditLogQueryInput & { databaseId: string },
  ): Promise<AuditLogQueryResponse>;
  logsQuery(auth: AuthContext, input: LogsQueryInput & { databaseId: string }): Promise<LogsQueryResponse>;
  logsWatch(auth: AuthContext, input: LogsWatchInput & { databaseId: string }): Promise<LogsWatchResponse>;
  databaseMove(auth: AuthContext, input: { databaseId: string; folderId: string | null }): Promise<DatabaseMeta>;
  databaseMoveMany(
    auth: AuthContext,
    input: { databaseIds: string[]; folderId: string | null },
  ): Promise<{ moved: DatabaseMeta[]; folderId: string | null }>;
  folderCreate(auth: AuthContext, input: { name: string }): Promise<DatabaseFolder>;
  folderRename(auth: AuthContext, input: { folderId: string; name: string }): Promise<DatabaseFolder>;
  folderDelete(auth: AuthContext, input: { folderId: string }): Promise<{ deleted: true; folderId: string }>;
  templatesList(auth: AuthContext): Promise<DatabaseTemplateInfo[]>;
  databaseTemplateSet(
    auth: AuthContext,
    input: { databaseId: string; template: { title: string; description?: string } | null },
  ): Promise<DatabaseTemplateInfo | null>;
  databaseDelete(
    auth: AuthContext,
    input: { databaseId: string; confirmDatabaseId: string },
  ): Promise<{ deleted: true; databaseId: string }>;
  databaseCheckpoint(auth: AuthContext, input: { databaseId: string; label?: string }): Promise<CheckpointRecord>;
  databaseRollback(
    auth: AuthContext,
    input: { databaseId: string; checkpointId: string },
  ): Promise<{ restored: true; checkpointId: string; bookmark: string }>;
  databaseGitStatus?(
    auth: AuthContext,
    input: { databaseId: string },
  ): Promise<{
    orgId: string;
    databaseId: string;
    gitUrl: string;
    head: string;
    refs: Array<{ name: string; oid: string }>;
    objectCount: number;
    deploy: {
      commit: string;
      ref: string;
      deployedAt: string;
      deployedBy: string | null;
    } | null;
  }>;
  databaseRecordGitDeploy?(
    auth: AuthContext,
    input: { databaseId: string; commit: string; ref?: string; force?: boolean },
  ): Promise<{
    commit: string;
    ref: string;
    deployedAt: string;
    deployedBy: string | null;
  }>;
  rulesGet(auth: AuthContext, input: { databaseId: string }): Promise<ActiveRulesBundle>;
  rulesPlan(auth: AuthContext, input: { databaseId: string; bundle: DatabaseRulesBundle }): Promise<RulesPlanResult>;
  rulesApply(
    auth: AuthContext,
    input: { databaseId: string; bundle: DatabaseRulesBundle; idempotencyKey?: string },
  ): Promise<RulesApplyResult>;
  rulesTest(auth: AuthContext, input: RulesTestInput & { databaseId: string }): Promise<RulesTestResult>;
  rolesList(
    auth: AuthContext,
    input: { databaseId: string },
  ): Promise<{ roles: Array<{ principalId: string; roles: string[] }> }>;
  rolesSet(
    auth: AuthContext,
    input: { databaseId: string; principalId: string; roles: string[] },
  ): Promise<{ principalId: string; roles: string[] }>;
  securityAudit(auth: AuthContext, input: { databaseId: string }): Promise<SecurityAuditReport>;
  recordsGet(auth: AuthContext, input: { databaseId: string; path: string }): Promise<RecordEnvelope>;
  recordsQuery(auth: AuthContext, input: { databaseId: string; query: QueryRequest }): Promise<QueryResponse>;
  recordsWatch(auth: AuthContext, input: { databaseId: string; watch: RecordsWatchRequest }): Promise<RecordsWatchResponse>;
  recordsMutate(
    auth: AuthContext,
    input: { databaseId: string; operations: BatchOperation[]; idempotencyKey?: string; ignoreHtmlErrors?: boolean },
  ): Promise<{ results: unknown[] }>;
  views(auth: AuthContext, databaseId: string): {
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
  agentSessions(auth: AuthContext, databaseId: string): Promise<AgentSessionInfo[]>;
  thread(auth: AuthContext, databaseId: string): {
    start(name?: string): Promise<AgentSessionInfo>;
    status(): Promise<AgentSessionInfo | null>;
    end(): Promise<{ ended: boolean }>;
  };
  sessionsManage(
    auth: AuthContext,
    input: {
      databaseId: string;
      action: "create" | "get" | "add_participant" | "remove_participant" | "close";
      sessionId?: string;
      agentId?: string;
      participants?: string[];
      participantId?: string;
      metadata?: Record<string, unknown>;
    },
  ): Promise<unknown>;
  assetsUpload(
    auth: AuthContext,
    input: {
      databaseId: string;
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
      databaseId: string;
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
      databaseId: string;
      path: string;
      field: string;
      edits: AssetTextEdit[];
      ifVersion?: number;
      ignoreHtmlErrors?: boolean;
    },
  ): Promise<unknown>;
  usageReport(auth: AuthContext, input: { databaseId?: string }): Promise<UsageReport>;
  orgConnections(auth: AuthContext): Promise<{ url: string }>;
  connectionsCatalog(auth: AuthContext): Promise<unknown>;
  connectionsInspect(auth: AuthContext, section: "overview" | "members"): Promise<unknown>;
  connectionsManage(auth: AuthContext, input: ConnectionChange): Promise<unknown>;
  connectionsConnect(auth: AuthContext, input: { databaseId: string; api: string }): Promise<{ url: string }>;
  apisList(auth: AuthContext, input: { databaseId: string }): Promise<unknown>;
  apisInstall(auth: AuthContext, input: { databaseId: string; id: string; api: PageApi }): Promise<unknown>;
  apisRemove(auth: AuthContext, input: { databaseId: string; id: string }): Promise<unknown>;
  apisFetch(
    auth: AuthContext,
    input: { databaseId: string; api?: string; url: string; method: string; headers?: Record<string, string>; body?: string },
  ): Promise<unknown>;
  /** Run `code` (`export default async function (env) { ... }`) against the database as the caller. */
  codeExecute(auth: AuthContext, input: { databaseId: string; code: string }): Promise<CodeExecuteResult>;
  /** What `env` holds for the caller, or one entry of it in full (TypeScript declarations included). */
  codeDescribe(auth: AuthContext, input: { databaseId: string; name?: string }): Promise<EnvEntryInfo[] | EnvEntryDescription>;
  /** Every installed binding's definition (as Security Rules let the caller read flamingo:bindings). */
  bindingsList(auth: AuthContext, input: { databaseId: string }): Promise<{ bindings: InstalledBinding[] }>;
  /** One stored binding's document (as Security Rules let the caller read it). */
  bindingsGet(auth: AuthContext, input: { databaseId: string; name: string }): Promise<unknown>;
  /** Install or replace a stored binding (owners). */
  bindingsInstall(auth: AuthContext, input: { databaseId: string; name: string; binding: BindingDefinitionInput }): Promise<unknown>;
  bindingsRemove(auth: AuthContext, input: { databaseId: string; name: string }): Promise<unknown>;
  secretsRequest(
    auth: AuthContext,
    input: { databaseId: string; path: string; field: string; label?: string },
  ): Promise<unknown>;
  pagesManage(auth: AuthContext, input: PagesManageInput): Promise<PagesManageResult>;
  commentsManage(auth: AuthContext, input: CommentsManageInput): Promise<CommentsManageResult>;
  pagesPreview(auth: AuthContext, input: PagePreviewInput): Promise<PagePreviewResult>;
  browserNavigate(auth: AuthContext, input: BrowserNavigateInput): Promise<BrowserSnapshotResult>;
  browserNavigateBack(auth: AuthContext, input: BrowserSessionInput): Promise<BrowserSnapshotResult>;
  browserNavigateForward(auth: AuthContext, input: BrowserSessionInput): Promise<BrowserSnapshotResult>;
  browserReload(auth: AuthContext, input: BrowserSessionInput): Promise<BrowserSnapshotResult>;
  browserSnapshot(auth: AuthContext, input: BrowserSnapshotInput): Promise<BrowserSnapshotResult>;
  browserClick(auth: AuthContext, input: BrowserClickInput): Promise<BrowserSnapshotResult>;
  browserHover(auth: AuthContext, input: BrowserHoverInput): Promise<BrowserSnapshotResult>;
  browserDrag(auth: AuthContext, input: BrowserDragInput): Promise<BrowserSnapshotResult>;
  browserType(auth: AuthContext, input: BrowserTypeInput): Promise<BrowserSnapshotResult>;
  browserFillForm(auth: AuthContext, input: BrowserFillFormInput): Promise<BrowserSnapshotResult>;
  browserSelectOption(auth: AuthContext, input: BrowserSelectOptionInput): Promise<BrowserSnapshotResult>;
  browserPressKey(auth: AuthContext, input: BrowserPressKeyInput): Promise<BrowserSnapshotResult>;
  browserMouseMoveXy(auth: AuthContext, input: BrowserMouseMoveInput): Promise<BrowserSnapshotResult>;
  browserMouseClickXy(auth: AuthContext, input: BrowserMouseClickInput): Promise<BrowserSnapshotResult>;
  browserMouseDragXy(auth: AuthContext, input: BrowserMouseDragInput): Promise<BrowserSnapshotResult>;
  browserTakeScreenshot(auth: AuthContext, input: BrowserTakeScreenshotInput): Promise<BrowserScreenshotResult>;
  browserConsoleMessages(auth: AuthContext, input: BrowserConsoleMessagesInput): Promise<BrowserConsoleResult>;
  browserNetworkRequests(auth: AuthContext, input: BrowserNetworkRequestsInput): Promise<BrowserNetworkResult>;
  browserEvaluate(auth: AuthContext, input: BrowserEvaluateInput): Promise<BrowserEvaluateResult>;
  browserWaitFor(auth: AuthContext, input: BrowserWaitForInput): Promise<BrowserSnapshotResult>;
  browserHandleDialog(auth: AuthContext, input: BrowserHandleDialogInput): Promise<BrowserDialogResult>;
  browserFileUpload(auth: AuthContext, input: BrowserFileUploadInput): Promise<BrowserSnapshotResult>;
  browserResize(auth: AuthContext, input: BrowserResizeInput): Promise<BrowserSnapshotResult>;
  browserTabs(auth: AuthContext, input: BrowserTabsInput): Promise<BrowserTabsResult>;
  browserSetRole(auth: AuthContext, input: BrowserSetRoleInput): Promise<BrowserSnapshotResult>;
  browserClose(auth: AuthContext, input: BrowserSessionInput): Promise<BrowserCloseResult>;
  docsGet(slug: string): Promise<{ slug: string; markdown: string }>;
}
