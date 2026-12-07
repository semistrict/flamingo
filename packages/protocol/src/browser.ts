import { z } from "zod";
import type { PreviewDevicePreset } from "./site.ts";
import type { PrincipalType } from "./types.ts";

/** Optional simulated user identity when a database owner/developer tests a site as another role. */
export const PreviewRoleUserInputSchema = z.object({
  uid: z
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe("Simulated principal UID (e.g. 'usr_viewer_1'). Defaults to the logged-in caller's UID."),
  displayName: z
    .string()
    .min(1)
    .max(120)
    .optional()
    .describe("Simulated display name shown in site.info().viewer.name and $actor."),
  principalType: z
    .enum(["user", "agent"])
    .optional()
    .describe("Simulated principal type ('user' default, or 'agent')."),
});
export type PreviewRoleUserInput = z.infer<typeof PreviewRoleUserInputSchema>;

/** Effective viewer identity and roles active in a preview browser tab or render. */
export interface BrowserRoleInfo {
  /** True when simulating roles/user as a database owner or developer; false when acting as the real logged-in caller. */
  simulated: boolean;
  uid: string | null;
  displayName: string | null;
  principalType: PrincipalType;
  roles: string[];
  isDeveloper: boolean;
}

export interface BrowserTabSummary {
  index: number;
  active: boolean;
  title: string;
  url: string;
  databaseId?: string;
  route?: string;
  mode: "saved" | "draft" | "standalone" | "blank";
  role?: BrowserRoleInfo;
}

export interface BrowserDialogEvent {
  type: string;
  message: string;
  defaultValue?: string;
  action: "accepted" | "dismissed";
  promptText?: string;
  autoHandled: boolean;
}

export type BrowserConsoleLevel = "error" | "warning" | "info" | "debug";

export interface BrowserConsoleEntry {
  level: BrowserConsoleLevel;
  type: string;
  text: string;
  timestamp: number;
}

export interface BrowserNetworkEntry {
  method: string;
  url: string;
  resourceType: string;
  status?: number;
  statusText?: string;
  failure?: string;
  blocked?: boolean;
  timestamp: number;
}

export interface BrowserSnapshotResult {
  sessionId: string;
  url: string;
  title: string;
  route?: string;
  databaseId?: string;
  mode: "saved" | "draft" | "standalone" | "blank";
  role: BrowserRoleInfo;
  snapshot: string;
  tabs?: BrowserTabSummary[];
  dialogs?: BrowserDialogEvent[];
  consoleSummary?: { total: number; errors: number; warnings: number };
  note?: string;
}

export interface BrowserScreenshotResult {
  sessionId: string;
  screenshotBase64: string;
  mimeType: "image/png" | "image/jpeg";
  width: number;
  height: number;
  url: string;
  title: string;
  element?: string;
  ref?: string;
}

export interface BrowserEvaluateResult {
  sessionId: string;
  url: string;
  value: unknown;
  valueJson: string;
  dialogs?: BrowserDialogEvent[];
}

export interface BrowserConsoleResult {
  sessionId: string;
  url: string;
  total: number;
  errors: number;
  warnings: number;
  messages: BrowserConsoleEntry[];
  pageErrors: string[];
}

export interface BrowserNetworkResult {
  sessionId: string;
  url: string;
  total: number;
  requests: BrowserNetworkEntry[];
}

export interface BrowserTabsResult {
  sessionId: string;
  activeTabIndex: number;
  tabs: BrowserTabSummary[];
  snapshot?: string;
  url?: string;
  title?: string;
  role?: BrowserRoleInfo;
}

export interface BrowserDialogResult {
  sessionId: string;
  status: "handled" | "queued";
  accept: boolean;
  promptText?: string;
  dialog?: BrowserDialogEvent;
  snapshot?: string;
  note: string;
}

export interface BrowserCloseResult {
  closed: boolean;
  sessionId?: string;
}

/* ----------------------------- Tool Input Types ----------------------------- */

export interface BrowserSessionInput {
  sessionId?: string;
}

export interface BrowserNavigateInput extends BrowserSessionInput {
  databaseId?: string;
  route?: string;
  html?: string;
  url?: string;
  device?: PreviewDevicePreset;
  width?: number;
  height?: number;
  deviceScaleFactor?: number;
  isMobile?: boolean;
  hasTouch?: boolean;
  userAgent?: string;
  colorScheme?: "dark" | "light";
  hideChrome?: boolean;
  /** Database owner/developer only: test the page as these exact roles (e.g. `["member"]`, `["viewer"]`, `["editor"]`). */
  asRoles?: string[];
  /** Database owner/developer only: optionally override the simulated viewer UID/displayName/principalType. */
  asUser?: PreviewRoleUserInput;
}

export interface BrowserSnapshotInput extends BrowserSessionInput {
  onlyInteractive?: boolean;
  includePatterns?: string[];
}

export type BrowserClickButton = "left" | "right" | "middle";
export type BrowserKeyModifier = "Alt" | "Control" | "ControlOrMeta" | "Meta" | "Shift";

export interface BrowserClickInput extends BrowserSessionInput {
  element?: string;
  ref: string;
  doubleClick?: boolean;
  button?: BrowserClickButton;
  modifiers?: BrowserKeyModifier[];
}

export interface BrowserHoverInput extends BrowserSessionInput {
  element?: string;
  ref: string;
}

export interface BrowserDragInput extends BrowserSessionInput {
  startElement: string;
  startRef: string;
  endElement: string;
  endRef: string;
}

export interface BrowserTypeInput extends BrowserSessionInput {
  element?: string;
  ref: string;
  text: string;
  submit?: boolean;
  slowly?: boolean;
}

export interface BrowserFillFormField {
  name: string;
  type: "textbox" | "checkbox" | "radio" | "combobox" | "slider";
  ref: string;
  value: string;
}

export interface BrowserFillFormInput extends BrowserSessionInput {
  fields: BrowserFillFormField[];
}

export interface BrowserSelectOptionInput extends BrowserSessionInput {
  element?: string;
  ref: string;
  values: string[];
}

export interface BrowserPressKeyInput extends BrowserSessionInput {
  key: string;
}

export interface BrowserMouseMoveInput extends BrowserSessionInput {
  element?: string;
  x: number;
  y: number;
}

export interface BrowserMouseClickInput extends BrowserSessionInput {
  element?: string;
  x: number;
  y: number;
  button?: BrowserClickButton;
  doubleClick?: boolean;
}

export interface BrowserMouseDragInput extends BrowserSessionInput {
  element?: string;
  startX: number;
  startY: number;
  endX: number;
  endY: number;
}

export interface BrowserTakeScreenshotInput extends BrowserSessionInput {
  type?: "png" | "jpeg";
  raw?: boolean;
  fullPage?: boolean;
  element?: string;
  ref?: string;
}

export interface BrowserConsoleMessagesInput extends BrowserSessionInput {
  level?: BrowserConsoleLevel;
  clear?: boolean;
}

export interface BrowserNetworkRequestsInput extends BrowserSessionInput {
  includeStatic?: boolean;
  clear?: boolean;
}

export interface BrowserEvaluateInput extends BrowserSessionInput {
  function: string;
  element?: string;
  ref?: string;
}

export interface BrowserWaitForInput extends BrowserSessionInput {
  time?: number;
  text?: string;
  textGone?: string;
}

export interface BrowserHandleDialogInput extends BrowserSessionInput {
  accept: boolean;
  promptText?: string;
}

export interface BrowserUploadFileItem {
  name: string;
  mimeType: string;
  contentBase64: string;
}

export interface BrowserFileUploadInput extends BrowserSessionInput {
  element?: string;
  ref: string;
  files: BrowserUploadFileItem[];
}

export interface BrowserResizeInput extends BrowserSessionInput {
  width?: number;
  height?: number;
  device?: PreviewDevicePreset;
  colorScheme?: "dark" | "light";
}

export interface BrowserTabsInput extends BrowserSessionInput {
  action: "list" | "new" | "select" | "close";
  index?: number;
  databaseId?: string;
  route?: string;
  html?: string;
  url?: string;
  asRoles?: string[];
  asUser?: PreviewRoleUserInput;
}

export interface BrowserSetRoleInput extends BrowserSessionInput {
  /** Exact roles to simulate (e.g. `["member"]`, `["viewer"]`, `["editor"]`), or `null` to reset to the logged-in caller. */
  roles: string[] | null;
  /** Optional simulated viewer identity (UID/displayName/principalType). Ignored when `roles` is `null`. */
  user?: PreviewRoleUserInput;
}
