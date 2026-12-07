import type {
  BrowserConsoleEntry,
  BrowserNetworkEntry,
  BrowserRoleInfo,
  PreviewDeviceProfile,
  PreviewRoleUserInput,
} from "@flamingo/protocol";

export interface PreviewBrowserDialogPolicy {
  accept: boolean;
  promptText?: string;
}

export interface PreviewBrowserRoleOverride {
  asRoles?: string[];
  asUser?: PreviewRoleUserInput;
}

export interface PreviewBrowserHistoryEntry {
  mode: "saved" | "draft" | "standalone" | "blank";
  databaseId?: string;
  route?: string;
  siteUrl?: string;
  framed: boolean;
  roleOverride?: PreviewBrowserRoleOverride;
  draftHtml?: string;
}

export interface PreviewBrowserTabState {
  tabId: string;
  targetId?: string;
  /** Per-tab isolated BrowserContext ID so cookies and IndexedDB never bleed across tabs/roles. */
  browserContextId?: string;
  mode: "saved" | "draft" | "standalone" | "blank";
  databaseId?: string;
  route?: string;
  siteUrl?: string;
  framed: boolean;
  sandboxBase?: string;
  device: PreviewDeviceProfile;
  colorScheme: "dark" | "light";
  hideChrome: boolean;
  roleOverride?: PreviewBrowserRoleOverride;
  roleInfo?: BrowserRoleInfo;
  title: string;
  url: string;
  consoleMessages: BrowserConsoleEntry[];
  pageErrors: string[];
  networkRequests: BrowserNetworkEntry[];
  dialogPolicy?: PreviewBrowserDialogPolicy;
  /** Last inline HTML used in draft or standalone mode (enables `browser_reload`). */
  draftHtml?: string;
  /** Highest drained in-page console collector sequence number. */
  lastConsoleSeq?: number;
  /** Bounded navigation history for reliable back/forward across saved, draft, and standalone pages. */
  history?: PreviewBrowserHistoryEntry[];
  historyIndex?: number;
}

export interface PreviewBrowserSessionState {
  sessionId: string;
  orgId: string;
  ownerUid: string;
  backendKind: "cf_browser" | "external_cdp";
  cdpSessionId?: string;
  /** Legacy session-wide context ID (kept for backwards compatibility with pre-per-tab sessions). */
  browserContextId?: string;
  activeTabIndex: number;
  tabs: PreviewBrowserTabState[];
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
  version?: number;
}

export interface PreviewBrowserDisposableHandle {
  sessionId: string;
  backendKind: "cf_browser" | "external_cdp";
  cdpSessionId?: string;
  browserContextIds: string[];
}

export interface PreviewRuntimeConsoleItem {
  seq: number;
  level: "error" | "warning" | "info" | "debug";
  type: string;
  text: string;
  timestamp: number;
}

export interface PreviewRuntimeSnapshotOutput {
  url: string;
  title: string;
  yaml: string;
  refCount: number;
}

export type PreviewRuntimeResult<T = { ok: true }> = T | { ok: false; code: string; message: string };

export interface FlamingoPreviewRuntimeContract {
  version: number;
  snapshot(): PreviewRuntimeSnapshotOutput;
  resolveRef(ref: string): unknown;
  refInfo(ref: string): PreviewRuntimeResult<{
    ok: true;
    x: number;
    y: number;
    width: number;
    height: number;
    tagName: string;
    editable: boolean;
    isSelect: boolean;
    isCheckboxOrRadio: boolean;
    isFileInput: boolean;
    isDraggable: boolean;
    disabled: boolean;
  }>;
  fillElement(ref: string, value: string): PreviewRuntimeResult;
  setChecked(ref: string, checked: boolean): PreviewRuntimeResult;
  selectOption(ref: string, values: string[]): PreviewRuntimeResult;
  dragElements(startRef: string, endRef: string): PreviewRuntimeResult;
  uploadFiles(
    ref: string,
    files: Array<{ name: string; mimeType: string; contentBase64: string }>,
  ): PreviewRuntimeResult;
  hasText(needle: string): boolean;
  evaluateFn(
    fnSource: string,
    ref: string | null,
  ): Promise<PreviewRuntimeResult<{ ok: true; value: unknown; valueJson: string }>>;
  drainConsole(afterSeq: number): { entries: PreviewRuntimeConsoleItem[]; pageErrors: string[]; lastSeq: number };
}
