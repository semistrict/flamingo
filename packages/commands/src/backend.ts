import type {
  ActiveRulesBundle,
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
  DatabaseAgentInfo,
  DatabaseFolder,
  DatabaseMeta,
  DatabaseRulesBundle,
  DatabaseSummary,
  DatabaseTemplateInfo,
  FeaturedExtensionEntry,
  InstalledExtensionRecord,
  LogsQueryInput,
  LogsQueryResponse,
  LogsWatchInput,
  LogsWatchResponse,
  OrgEncryptionConfig,
  OrgEncryptionSetInput,
  OrgOverview,
  OrgThemeInput,
  PageApi,
  PagePreviewInput,
  PagePreviewResult,
  QueryRequest,
  QueryResponse,
  RecordsWatchRequest,
  RecordsWatchResponse,
  ResolvedOrgTheme,
  RulesApplyResult,
  RulesPlanResult,
  RulesTestInput,
  RulesTestResult,
  SecurityAuditReport,
  ToolCallResult,
  ToolDefinitionInput,
  ToolInfo,
  UsageReport,
} from "@flamingo/protocol";

/** An asset stored in one step from inline bytes (`assets_write({ action: "upload", contentBase64 })`). */
export interface StagedAsset {
  assetId: string;
  status: "staged_verified";
  sizeBytes: number;
  sha256: string;
}

/**
 * The rule for changing an organization's encryption key (`org_manage` `set_encryption` / `remove_encryption`): the
 * organization `admin` role. The commands check it before reading their input (`authorize`), and
 * every backend checks it again where it makes the change, so no other entry into the backend can
 * skip it.
 */
export function assertCanManageEncryption(backend: Pick<FlamingoBackend, "assertOrgAdmin">, auth: AuthContext): Promise<void> {
  return backend.assertOrgAdmin(auth, "configure the organization's encryption key");
}

/**
 * What the runtime provides to run Flamingo commands: one method per operation, each acting as
 * the caller `auth`. The Cloudflare Worker implements it over its Durable Objects; a future
 * Node runtime implements the same interface.
 */
export interface FlamingoBackend {
  /** Refuse (`FORBIDDEN_SCOPE`) unless the caller has the organization `admin` role; `action` says what for. */
  assertOrgAdmin(auth: AuthContext, action: string): Promise<void>;
  orgOverview(auth: AuthContext): Promise<OrgOverview>;
  orgAuditLog(auth: AuthContext, input: AuditLogQueryInput): Promise<AuditLogQueryResponse>;
  orgThemeGet(auth: AuthContext): Promise<ResolvedOrgTheme>;
  orgThemeSet(auth: AuthContext, input: { theme: OrgThemeInput | null }): Promise<ResolvedOrgTheme>;
  orgEncryptionGet(auth: AuthContext): Promise<OrgEncryptionConfig>;
  orgEncryptionSet(auth: AuthContext, input: OrgEncryptionSetInput): Promise<OrgEncryptionConfig>;
  orgEncryptionRemove(auth: AuthContext): Promise<OrgEncryptionConfig>;
  databaseCreate(auth: AuthContext, input: CreateDatabaseInput): Promise<DatabaseMeta>;
  databaseClone(auth: AuthContext, input: CloneDatabaseInput): Promise<ClonedDatabase>;
  databaseRename(auth: AuthContext, input: { databaseId: string; name: string }): Promise<DatabaseMeta>;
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
  extensionsList(
    auth: AuthContext,
    input: { databaseId?: string },
  ): Promise<{ extensions: InstalledExtensionRecord[]; featured: FeaturedExtensionEntry[]; agents?: DatabaseAgentInfo[] }>;
  extensionsInstall(
    auth: AuthContext,
    input: { databaseId?: string; scope?: "database" | "org"; source: string; sha256?: string },
  ): Promise<InstalledExtensionRecord>;
  extensionsRemove(
    auth: AuthContext,
    input: { databaseId?: string; scope?: "database" | "org"; extensionId: string },
  ): Promise<{ removed: boolean; extensionId: string }>;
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
  recordsQuery(auth: AuthContext, input: { databaseId: string; query: QueryRequest }): Promise<QueryResponse>;
  recordsWatch(auth: AuthContext, input: { databaseId: string; watch: RecordsWatchRequest }): Promise<RecordsWatchResponse>;
  recordsMutate(
    auth: AuthContext,
    input: { databaseId: string; operations: BatchOperation[]; idempotencyKey?: string; ignoreHtmlErrors?: boolean },
  ): Promise<{ results: unknown[] }>;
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
  apisList(auth: AuthContext, input: { databaseId: string }): Promise<unknown>;
  apisInstall(auth: AuthContext, input: { databaseId: string; id: string; api: PageApi }): Promise<unknown>;
  apisRemove(auth: AuthContext, input: { databaseId: string; id: string }): Promise<unknown>;
  apisFetch(
    auth: AuthContext,
    input: { databaseId: string; url: string; method: string; headers?: Record<string, string>; body?: string },
  ): Promise<unknown>;
  /** The tools (`flamingo:tools`) the caller may call. */
  toolsList(auth: AuthContext, input: { databaseId: string }): Promise<{ tools: ToolInfo[] }>;
  /** One tool's whole definition, source included (its document, as Security Rules let the caller read it). */
  toolsGet(auth: AuthContext, input: { databaseId: string; name: string }): Promise<unknown>;
  /** Install or replace a tool (owners and developers). */
  toolsInstall(auth: AuthContext, input: { databaseId: string; name: string; tool: ToolDefinitionInput }): Promise<unknown>;
  toolsRemove(auth: AuthContext, input: { databaseId: string; name: string }): Promise<unknown>;
  /** Call a tool as the caller. */
  toolsCall(auth: AuthContext, input: { databaseId: string; name: string; input: Record<string, unknown> }): Promise<ToolCallResult>;
  /** Run code (the body of `async (input, ctx) => …`) against the database as the caller. */
  toolsRun(auth: AuthContext, input: { databaseId: string; code: string; input: Record<string, unknown> }): Promise<ToolCallResult>;
  secretsRequest(
    auth: AuthContext,
    input: { databaseId: string; path: string; field: string; label?: string },
  ): Promise<unknown>;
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
