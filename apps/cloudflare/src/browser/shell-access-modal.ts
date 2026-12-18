import { throwHttpError } from "@flamingo/client";
import {
  FlamingoError,
  toFlamingoError,
  type ApiAccessRequestOptions,
  type GrantedResource,
  type PageApiGrantState,
  type PageApiStatus,
  type ThemeAppearance,
} from "@flamingo/protocol";
import { SITE_REQUEST_HEADER } from "../sites/shell-config.ts";

/**
 * Spoof-proof Flamingo Shell Connection & Sub-Account Resource Picker Modal (`<flamingo-access-modal>`).
 *
 * Mounted directly in the parent Flamingo Shell frame inside Shadow DOM so sandboxed pages can
 * neither inspect nor mimic Flamingo's own trust chrome. All untrusted strings (such as the app's
 * optional `reason`) are rendered strictly with `textContent` inside an attributed "App's note" box.
 */

export interface OpenAccessModalParams {
  apiBase: string;
  databaseName: string;
  apiId: string;
  options?: ApiAccessRequestOptions;
  appearance: ThemeAppearance;
  connectPopup: () => Promise<void>;
}

interface ResourceTypeMeta {
  kind: string;
  label: string;
  pluralLabel: string;
  description?: string;
}

interface RawResourceTypeMeta {
  kind: string;
  label?: string;
  pluralLabel?: string;
  description?: string;
}

interface RawApiAccessResponse {
  apiId?: string;
  id?: string;
  name?: string | null;
  apiName?: string | null;
  provider?: string | { id?: string; name?: string } | null;
  providerName?: string | null;
  connectionName?: string | null;
  databaseName?: string | null;
  hosts?: string[];
  scopes?: string[];
  requestedScopes?: string[];
  state?: PageApiGrantState;
  grantState?: PageApiGrantState;
  canSetup?: boolean;
  setupUrl?: string | null;
  canApprove?: boolean;
  requestedAutomation?: boolean;
  canEditResources?: boolean;
  connected?: boolean | null;
  accountLabel?: string | null;
  resources?: GrantedResource[];
  availableResourceTypes?: Array<string | RawResourceTypeMeta>;
  resourceTypes?: RawResourceTypeMeta[];
  status?: PageApiStatus;
}

interface NormalizedAccess {
  apiId: string;
  apiTitle: string;
  providerLabel: string;
  connectionName: string | null;
  databaseName: string;
  hosts: string[];
  scopes: string[];
  grantState: PageApiGrantState;
  canSetup: boolean;
  setupUrl: string;
  canApprove: boolean;
  requestedAutomation: boolean;
  canEditResources: boolean;
  connected: boolean | null;
  accountLabel: string | null;
  resources: GrantedResource[];
  availableResourceTypes: ResourceTypeMeta[];
  status?: PageApiStatus;
}

interface DiscoveredItem {
  id: string;
  label: string;
  subtitle?: string;
  meta?: Record<string, string>;
  selected?: boolean;
}

interface RawResourcesResponse {
  kind?: string;
  label?: string;
  pluralLabel?: string;
  description?: string;
  items?: DiscoveredItem[];
  resources?: DiscoveredItem[];
  options?: DiscoveredItem[];
  selected?: Array<string | GrantedResource>;
  granted?: Array<string | GrantedResource>;
}

interface SanitizedOptions {
  reason?: string;
  resource?: {
    kind: string;
    multiple: boolean;
    label?: string;
    required?: boolean;
  };
}

const PROVIDER_DISPLAY_NAMES: Record<string, string> = {
  github: "GitHub",
  gitlab: "GitLab",
  cloudflare: "Cloudflare",
  aws: "AWS",
  google: "Google",
  "google-workspace": "Google Workspace",
  slack: "Slack",
  linear: "Linear",
  notion: "Notion",
  stripe: "Stripe",
  figma: "Figma",
  jira: "Jira",
  discord: "Discord",
  openai: "OpenAI",
  anthropic: "Anthropic",
  vercel: "Vercel",
  sentry: "Sentry",
  datadog: "Datadog",
  hubspot: "HubSpot",
  salesforce: "Salesforce",
};

const RESOURCE_LABELS: Record<string, { label: string; pluralLabel: string; placeholder: string }> = {
  repo: { label: "repository", pluralLabel: "repositories", placeholder: "owner/repo" },
  repository: { label: "repository", pluralLabel: "repositories", placeholder: "owner/repo" },
  account: { label: "account", pluralLabel: "accounts", placeholder: "Account ID" },
  zone: { label: "zone", pluralLabel: "zones", placeholder: "Zone ID" },
  bucket: { label: "S3 bucket", pluralLabel: "S3 buckets", placeholder: "my-bucket-name" },
  region: { label: "AWS region", pluralLabel: "AWS regions", placeholder: "us-east-1" },
  calendar: { label: "calendar", pluralLabel: "calendars", placeholder: "primary or calendar ID" },
  channel: { label: "channel", pluralLabel: "channels", placeholder: "C01234567" },
  project: { label: "project", pluralLabel: "projects", placeholder: "Project ID" },
  team: { label: "team", pluralLabel: "teams", placeholder: "Team ID" },
  workspace: { label: "workspace", pluralLabel: "workspaces", placeholder: "Workspace ID" },
};

const LIGHT_TOKENS = `
  color-scheme: light;
  --fam-backdrop: rgba(15, 23, 42, 0.48);
  --fam-bg: #ffffff;
  --fam-surface: #f5f6fa;
  --fam-surface-hover: #eceef6;
  --fam-fg: #141726;
  --fam-muted: #5b6178;
  --fam-border: rgba(15, 23, 42, 0.12);
  --fam-border-strong: rgba(15, 23, 42, 0.22);
  --fam-primary: var(--primary, #d6336c);
  --fam-primary-hover: color-mix(in oklch, var(--fam-primary) 90%, #000000);
  --fam-primary-fg: #ffffff;
  --fam-accent-bg: color-mix(in oklch, var(--fam-primary) 10%, transparent);
  --fam-accent-border: color-mix(in oklch, var(--fam-primary) 28%, transparent);
  --fam-info-bg: rgba(2, 132, 199, 0.08);
  --fam-info-border: rgba(2, 132, 199, 0.24);
  --fam-info-fg: #0369a1;
  --fam-success-bg: rgba(5, 150, 105, 0.09);
  --fam-success-border: rgba(5, 150, 105, 0.28);
  --fam-success-fg: #047857;
  --fam-danger-bg: rgba(220, 38, 38, 0.08);
  --fam-danger-border: rgba(220, 38, 38, 0.28);
  --fam-danger-fg: #b91c1c;
  --fam-input-bg: #ffffff;
  --fam-shadow: 0 24px 64px rgba(15, 23, 42, 0.22), 0 0 0 1px rgba(15, 23, 42, 0.08);
`;

const STYLE = `
:host {
  all: initial;
  color-scheme: dark;
  --fam-backdrop: rgba(7, 8, 15, 0.72);
  --fam-bg: #141624;
  --fam-surface: #1b1e30;
  --fam-surface-hover: #23273d;
  --fam-fg: #f4f4f8;
  --fam-muted: #9a9fb8;
  --fam-border: rgba(255, 255, 255, 0.12);
  --fam-border-strong: rgba(255, 255, 255, 0.22);
  --fam-primary: var(--primary, #e5487f);
  --fam-primary-hover: color-mix(in oklch, var(--fam-primary) 88%, #ffffff);
  --fam-primary-fg: #ffffff;
  --fam-accent-bg: color-mix(in oklch, var(--fam-primary) 14%, transparent);
  --fam-accent-border: color-mix(in oklch, var(--fam-primary) 34%, transparent);
  --fam-info-bg: rgba(56, 189, 248, 0.1);
  --fam-info-border: rgba(56, 189, 248, 0.28);
  --fam-info-fg: #bae6fd;
  --fam-success-bg: rgba(52, 211, 153, 0.12);
  --fam-success-border: rgba(52, 211, 153, 0.32);
  --fam-success-fg: #6ee7b7;
  --fam-danger-bg: rgba(248, 113, 113, 0.12);
  --fam-danger-border: rgba(248, 113, 113, 0.34);
  --fam-danger-fg: #fca5a5;
  --fam-input-bg: #0f111d;
  --fam-shadow: 0 24px 64px rgba(0, 0, 0, 0.55), 0 0 0 1px rgba(255, 255, 255, 0.06);
  --fam-radius: min(var(--radius, 14px), 16px);
  --fam-font: var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, sans-serif);
  --fam-mono: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace);
  position: fixed;
  inset: 0;
  z-index: 2147483002;
  font-family: var(--fam-font);
  font-size: 13.5px;
  line-height: 1.5;
  color: var(--fam-fg);
}

@media (prefers-color-scheme: light) {
  :host(:not([data-flamingo-appearance="dark"])) { ${LIGHT_TOKENS} }
}

:host([data-flamingo-appearance="light"]) { ${LIGHT_TOKENS} }

*, *::before, *::after { box-sizing: border-box; }

.backdrop {
  position: fixed;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  background: var(--fam-backdrop);
  backdrop-filter: blur(6px);
  -webkit-backdrop-filter: blur(6px);
  animation: fam-fade 140ms ease-out;
}

.dialog {
  width: 100%;
  max-width: 492px;
  max-height: min(680px, calc(100dvh - 32px));
  display: flex;
  flex-direction: column;
  background: var(--fam-bg);
  color: var(--fam-fg);
  border: 1px solid var(--fam-border);
  border-radius: var(--fam-radius);
  box-shadow: var(--fam-shadow);
  overflow: hidden;
  outline: none;
  animation: fam-pop 160ms cubic-bezier(0.16, 1, 0.3, 1);
}

@keyframes fam-fade {
  from { opacity: 0; }
  to { opacity: 1; }
}

@keyframes fam-pop {
  from { opacity: 0; transform: translateY(8px) scale(0.985); }
  to { opacity: 1; transform: translateY(0) scale(1); }
}

.header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 16px 18px 14px;
  border-bottom: 1px solid var(--fam-border);
}

.header-main {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.badge-row {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
  font-weight: 600;
  letter-spacing: 0.01em;
  color: var(--fam-primary);
}

.shield-icon {
  width: 14px;
  height: 14px;
  flex-shrink: 0;
}

.title {
  margin: 0;
  font-size: 16px;
  font-weight: 650;
  line-height: 1.3;
  letter-spacing: -0.015em;
  color: var(--fam-fg);
  overflow-wrap: anywhere;
}

.subtitle {
  margin: 0;
  font-size: 12.5px;
  color: var(--fam-muted);
  overflow-wrap: anywhere;
}

.close-btn {
  all: unset;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border-radius: 8px;
  color: var(--fam-muted);
  font-size: 18px;
  line-height: 1;
  cursor: pointer;
  flex-shrink: 0;
  transition: background 120ms ease, color 120ms ease;
}

.close-btn:hover {
  background: var(--fam-surface-hover);
  color: var(--fam-fg);
}

.body {
  padding: 16px 18px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-height: 0;
}

.note-box {
  padding: 10px 12px;
  border-radius: 10px;
  background: var(--fam-surface);
  border: 1px solid var(--fam-border);
  border-left: 3px solid var(--fam-border-strong);
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.note-label {
  font-size: 11px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--fam-muted);
}

.note-text {
  margin: 0;
  font-size: 13px;
  color: var(--fam-fg);
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}

.copy {
  margin: 0;
  font-size: 13.5px;
  color: var(--fam-fg);
}

.muted {
  color: var(--fam-muted);
  font-size: 12.5px;
}

.card {
  padding: 12px 14px;
  border-radius: 10px;
  background: var(--fam-surface);
  border: 1px solid var(--fam-border);
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.meta-row {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.meta-label {
  font-size: 11px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--fam-muted);
}

.pills {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.pill {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--fam-bg);
  border: 1px solid var(--fam-border);
  font-family: var(--fam-mono);
  font-size: 11.5px;
  color: var(--fam-fg);
  max-width: 100%;
  overflow-wrap: anywhere;
}

.callout {
  padding: 10px 12px;
  border-radius: 10px;
  font-size: 12.5px;
  line-height: 1.45;
  border: 1px solid var(--fam-info-border);
  background: var(--fam-info-bg);
  color: var(--fam-info-fg);
}

.callout.success {
  border-color: var(--fam-success-border);
  background: var(--fam-success-bg);
  color: var(--fam-success-fg);
}

.callout.danger {
  border-color: var(--fam-danger-border);
  background: var(--fam-danger-bg);
  color: var(--fam-danger-fg);
}

.checkbox-row {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  padding: 10px 12px;
  border-radius: 10px;
  background: var(--fam-surface);
  border: 1px solid var(--fam-border);
  cursor: pointer;
  user-select: none;
}

.checkbox-row input[type="checkbox"] {
  margin-top: 2px;
  width: 15px;
  height: 15px;
  accent-color: var(--fam-primary);
  cursor: pointer;
  flex-shrink: 0;
}

.checkbox-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.checkbox-title {
  font-size: 13px;
  font-weight: 550;
  color: var(--fam-fg);
}

.checkbox-desc {
  font-size: 12px;
  color: var(--fam-muted);
}

.search-input,
.text-input {
  width: 100%;
  padding: 8px 11px;
  border-radius: 9px;
  border: 1px solid var(--fam-border-strong);
  background: var(--fam-input-bg);
  color: var(--fam-fg);
  font-family: var(--fam-font);
  font-size: 13px;
  line-height: 1.4;
  outline: none;
  transition: border-color 120ms ease, box-shadow 120ms ease;
}

.search-input::placeholder,
.text-input::placeholder {
  color: var(--fam-muted);
}

.search-input:focus,
.text-input:focus {
  border-color: var(--fam-primary);
  box-shadow: 0 0 0 2px var(--fam-accent-bg);
}

.resource-list {
  display: flex;
  flex-direction: column;
  gap: 5px;
  max-height: 248px;
  overflow-y: auto;
  padding: 2px;
}

.resource-item {
  all: unset;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 9px 11px;
  border-radius: 10px;
  border: 1px solid var(--fam-border);
  background: var(--fam-surface);
  cursor: pointer;
  transition: background 110ms ease, border-color 110ms ease;
  text-align: left;
}

.resource-item:hover {
  background: var(--fam-surface-hover);
  border-color: var(--fam-border-strong);
}

.resource-item[aria-checked="true"] {
  background: var(--fam-accent-bg);
  border-color: var(--fam-accent-border);
}

.resource-item.readonly {
  cursor: default;
}

.resource-item.readonly:hover {
  background: var(--fam-surface);
  border-color: var(--fam-border);
}

.indicator {
  width: 16px;
  height: 16px;
  flex-shrink: 0;
  border: 1.5px solid var(--fam-border-strong);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--fam-bg);
  transition: border-color 110ms ease, background 110ms ease;
}

.indicator.radio { border-radius: 999px; }
.indicator.checkbox { border-radius: 4px; }

.resource-item[aria-checked="true"] .indicator {
  border-color: var(--fam-primary);
  background: var(--fam-primary);
}

.indicator-mark {
  display: none;
}

.resource-item[aria-checked="true"] .indicator-mark {
  display: block;
}

.indicator.radio .indicator-mark {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: #ffffff;
}

.indicator.checkbox .indicator-mark {
  color: #ffffff;
  font-size: 11px;
  font-weight: 700;
  line-height: 1;
}

.resource-meta {
  min-width: 0;
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.resource-label {
  font-size: 13px;
  font-weight: 550;
  color: var(--fam-fg);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.resource-sub {
  font-size: 11.5px;
  color: var(--fam-muted);
  font-family: var(--fam-mono);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tag {
  font-size: 10.5px;
  font-weight: 600;
  padding: 2px 6px;
  border-radius: 999px;
  background: var(--fam-bg);
  border: 1px solid var(--fam-border);
  color: var(--fam-muted);
  white-space: nowrap;
}

.manual-box {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 11px 12px;
  border-radius: 10px;
  background: var(--fam-surface);
  border: 1px solid var(--fam-border);
}

.manual-row {
  display: flex;
  gap: 8px;
}

.manual-row .text-input {
  flex: 1;
  min-width: 0;
}

.empty-state {
  padding: 18px 12px;
  text-align: center;
  color: var(--fam-muted);
  font-size: 12.5px;
  border-radius: 10px;
  border: 1px dashed var(--fam-border-strong);
}

.loading-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 14px 2px;
  color: var(--fam-muted);
  font-size: 13px;
}

.spinner {
  width: 16px;
  height: 16px;
  border-radius: 999px;
  border: 2px solid var(--fam-border-strong);
  border-top-color: var(--fam-primary);
  animation: fam-spin 680ms linear infinite;
  flex-shrink: 0;
}

@keyframes fam-spin {
  to { transform: rotate(360deg); }
}

.footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 12px 18px 14px;
  border-top: 1px solid var(--fam-border);
  background: color-mix(in oklch, var(--fam-surface) 45%, var(--fam-bg));
}

.footer-left {
  font-size: 12px;
  color: var(--fam-muted);
  min-width: 0;
}

.footer-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  justify-content: flex-end;
  margin-left: auto;
}

.btn {
  all: unset;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 7px 14px;
  border-radius: 9px;
  font-size: 13px;
  font-weight: 600;
  line-height: 1.3;
  cursor: pointer;
  white-space: nowrap;
  transition: background 120ms ease, border-color 120ms ease, opacity 120ms ease;
}

.btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.btn-primary {
  background: var(--fam-primary);
  color: var(--fam-primary-fg);
}

.btn-primary:hover:not(:disabled) {
  background: var(--fam-primary-hover);
}

.btn-secondary {
  background: var(--fam-surface);
  color: var(--fam-fg);
  border: 1px solid var(--fam-border-strong);
}

.btn-secondary:hover:not(:disabled) {
  background: var(--fam-surface-hover);
}

.btn-ghost {
  color: var(--fam-muted);
  padding: 7px 10px;
}

.btn-ghost:hover:not(:disabled) {
  background: var(--fam-surface-hover);
  color: var(--fam-fg);
}

.close-btn:focus-visible,
.btn:focus-visible,
.resource-item:focus-visible {
  outline: 2px solid var(--fam-primary);
  outline-offset: 2px;
}

.type-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

@media (max-width: 480px) {
  .backdrop { padding: 10px; }
  .header, .body, .footer { padding-left: 14px; padding-right: 14px; }
}
`;

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])';

interface ActiveModal {
  key: string;
  promise: Promise<PageApiStatus>;
  setAppearance(pref: ThemeAppearance): void;
  dismiss(): void;
}

let activeModal: ActiveModal | null = null;
const pendingByKey = new Map<string, Promise<PageApiStatus>>();
let modalQueue: Promise<unknown> = Promise.resolve();
let currentAppearance: ThemeAppearance = "system";

/** Sync light/dark/system appearance onto the currently open modal, if any. */
export function setAccessModalAppearance(appearance: ThemeAppearance): void {
  currentAppearance = appearance;
  activeModal?.setAppearance(appearance);
}

/** Dismiss any open modal (for example, when the sandboxed page unloads). */
export function dismissAccessModal(): void {
  activeModal?.dismiss();
}

/**
 * Open the trusted Flamingo Shell Connection & Resource Access modal.
 * Coalesces duplicate calls for the same `(apiId, resource.kind)` while open or queued,
 * and serializes distinct calls so only one `<flamingo-access-modal>` is ever shown at a time.
 */
export function openAccessModal(params: OpenAccessModalParams): Promise<PageApiStatus> {
  const apiId = typeof params.apiId === "string" ? params.apiId.trim() : "";
  if (!apiId || apiId.length > 128) {
    return Promise.reject(new FlamingoError("INVALID_QUERY", "Supply a valid API name."));
  }
  const sanitizedOptions = sanitizeOptions(params.options);
  currentAppearance = params.appearance;
  const key = `${apiId}::${sanitizedOptions.resource?.kind ?? ""}`;

  const existing = pendingByKey.get(key);
  if (existing) return existing;

  const run = modalQueue
    .then(
      () => mountModal({ ...params, apiId }, sanitizedOptions, key),
      () => mountModal({ ...params, apiId }, sanitizedOptions, key),
    )
    .finally(() => {
      if (pendingByKey.get(key) === run) pendingByKey.delete(key);
    });
  pendingByKey.set(key, run);
  modalQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function sanitizeOptions(raw?: ApiAccessRequestOptions): SanitizedOptions {
  if (!raw || typeof raw !== "object") return {};
  const result: SanitizedOptions = {};
  if (typeof raw.reason === "string") {
    const trimmed = raw.reason.trim().slice(0, 240);
    if (trimmed) result.reason = trimmed;
  }
  if (raw.resource && typeof raw.resource === "object" && typeof raw.resource.kind === "string") {
    const kind = raw.resource.kind.trim().slice(0, 64);
    if (kind) {
      result.resource = {
        kind,
        multiple: Boolean(raw.resource.multiple),
        ...(typeof raw.resource.label === "string" && raw.resource.label.trim()
          ? { label: raw.resource.label.trim().slice(0, 80) }
          : {}),
        ...(typeof raw.resource.required === "boolean" ? { required: raw.resource.required } : {}),
      };
    }
  }
  return result;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function createShieldIcon(): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("fill", "none");
  svg.setAttribute("aria-hidden", "true");
  svg.classList.add("shield-icon");
  const path = document.createElementNS(ns, "path");
  path.setAttribute(
    "d",
    "M8 1.5L2.75 3.6V7.7C2.75 11.05 4.98 13.86 8 14.75C11.02 13.86 13.25 11.05 13.25 7.7V3.6L8 1.5Z",
  );
  path.setAttribute("stroke", "currentColor");
  path.setAttribute("stroke-width", "1.4");
  path.setAttribute("stroke-linejoin", "round");
  const check = document.createElementNS(ns, "path");
  check.setAttribute("d", "M5.75 8.15L7.25 9.65L10.4 6.5");
  check.setAttribute("stroke", "currentColor");
  check.setAttribute("stroke-width", "1.4");
  check.setAttribute("stroke-linecap", "round");
  check.setAttribute("stroke-linejoin", "round");
  svg.append(path, check);
  return svg;
}

function titleCase(value: string): string {
  return value
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((part) => part[0]!.toUpperCase() + part.slice(1))
    .join(" ");
}

function describeResourceKind(kind: string, meta?: ResourceTypeMeta, overrideLabel?: string): {
  label: string;
  pluralLabel: string;
  placeholder: string;
} {
  const known = RESOURCE_LABELS[kind.toLowerCase()];
  const label = overrideLabel || meta?.label || known?.label || kind;
  const pluralLabel = overrideLabel || meta?.pluralLabel || known?.pluralLabel || `${label}s`;
  const placeholder = known?.placeholder || `Enter ${label} ID`;
  return { label, pluralLabel, placeholder };
}

function formatProviderName(raw: RawApiAccessResponse, fallbackId: string): string {
  if (raw.providerName && raw.providerName.trim()) return raw.providerName.trim();
  if (raw.provider && typeof raw.provider === "object" && raw.provider.name?.trim()) {
    return raw.provider.name.trim();
  }
  const providerId =
    typeof raw.provider === "string"
      ? raw.provider
      : raw.provider && typeof raw.provider === "object"
        ? raw.provider.id
        : undefined;
  if (providerId) {
    return PROVIDER_DISPLAY_NAMES[providerId.toLowerCase()] ?? titleCase(providerId);
  }
  if (raw.name && raw.name.trim()) return raw.name.trim();
  if (raw.connectionName && raw.connectionName.trim()) return titleCase(raw.connectionName.trim());
  return titleCase(fallbackId);
}

function normalizeAccess(
  raw: RawApiAccessResponse,
  apiId: string,
  fallbackDbName: string,
): NormalizedAccess {
  const providerLabel = formatProviderName(raw, apiId);
  const metaByKind = new Map<string, RawResourceTypeMeta>();
  for (const rt of raw.resourceTypes ?? []) {
    if (rt && typeof rt.kind === "string") metaByKind.set(rt.kind, rt);
  }
  const availableResourceTypes: ResourceTypeMeta[] = [];
  const seenKinds = new Set<string>();
  const rawTypes = raw.availableResourceTypes ?? raw.status?.availableResourceTypes ?? [];
  for (const entry of rawTypes) {
    const kind = typeof entry === "string" ? entry : entry?.kind;
    if (!kind || seenKinds.has(kind)) continue;
    seenKinds.add(kind);
    const meta = typeof entry === "object" ? entry : metaByKind.get(kind);
    const known = RESOURCE_LABELS[kind.toLowerCase()];
    availableResourceTypes.push({
      kind,
      label: meta?.label || known?.label || kind,
      pluralLabel: meta?.pluralLabel || known?.pluralLabel || `${kind}s`,
      ...(meta?.description ? { description: meta.description } : {}),
    });
  }

  const apiTitle =
    (raw.name && raw.name.trim()) ||
    (raw.apiName && raw.apiName.trim()) ||
    providerLabel ||
    apiId;

  const grantState: PageApiGrantState =
    raw.grantState ?? raw.state ?? raw.status?.grantState ?? "ready";

  return {
    apiId: raw.apiId ?? raw.id ?? apiId,
    apiTitle,
    providerLabel,
    connectionName: raw.connectionName ?? raw.status?.connectionName ?? null,
    databaseName: raw.databaseName?.trim() || fallbackDbName,
    hosts: raw.hosts ?? raw.status?.hosts ?? [],
    scopes: raw.scopes ?? raw.requestedScopes ?? [],
    grantState,
    canSetup: Boolean(raw.canSetup),
    setupUrl: raw.setupUrl?.trim() || "/settings/connections",
    canApprove: Boolean(raw.canApprove),
    requestedAutomation: Boolean(raw.requestedAutomation),
    canEditResources: Boolean(raw.canEditResources),
    connected: raw.connected ?? raw.status?.connected ?? null,
    accountLabel: raw.accountLabel ?? null,
    resources: Array.isArray(raw.resources)
      ? raw.resources
      : Array.isArray(raw.status?.resources)
        ? raw.status.resources
        : [],
    availableResourceTypes,
    ...(raw.status ? { status: raw.status } : {}),
  };
}

function safeSetupUrl(raw: string): string {
  try {
    const parsed = new URL(raw, location.origin);
    if (parsed.origin === location.origin || parsed.protocol === "https:") {
      return parsed.href;
    }
  } catch {
    // Fall back to default connections settings path.
  }
  return new URL("/settings/connections", location.origin).href;
}

function applyAppearanceAttr(host: HTMLElement, appearance: ThemeAppearance): void {
  if (appearance === "dark" || appearance === "light") {
    host.setAttribute("data-flamingo-appearance", appearance);
  } else {
    host.removeAttribute("data-flamingo-appearance");
  }
}

function fallbackStatus(apiId: string, access: NormalizedAccess | null): PageApiStatus {
  if (access?.status) return access.status;
  return {
    id: apiId,
    name: access?.apiTitle ?? null,
    hosts: access?.hosts ?? [],
    auth: "connection",
    tokens: null,
    connected: access?.connected ?? null,
    connectUrl: null,
    connectionName: access?.connectionName ?? null,
    grantState: access?.grantState ?? "needs_setup",
    resources: access?.resources ?? [],
    availableResourceTypes: access?.availableResourceTypes.map((t) => t.kind) ?? [],
  };
}

function errorMessage(err: unknown): string {
  const flg = toFlamingoError(err);
  return flg.hint ? `${flg.message} ${flg.hint}` : flg.message;
}

function mountModal(
  params: OpenAccessModalParams,
  options: SanitizedOptions,
  key: string,
): Promise<PageApiStatus> {
  const { apiBase, apiId, databaseName, connectPopup } = params;
  const encodedApiId = encodeURIComponent(apiId);
  const apiUrl = `${apiBase}/apis/${encodedApiId}`;

  const previouslyFocused =
    document.activeElement instanceof HTMLElement ? document.activeElement : null;

  const host = document.createElement("flamingo-access-modal");
  applyAppearanceAttr(host, currentAppearance);
  const shadow = host.attachShadow({ mode: "open" });

  const style = el("style");
  style.textContent = STYLE;

  const backdrop = el("div", "backdrop");
  const dialog = el("div", "dialog");
  dialog.setAttribute("role", "dialog");
  dialog.setAttribute("aria-modal", "true");
  dialog.setAttribute("aria-label", "Flamingo Connection Access");
  dialog.tabIndex = -1;

  // Header
  const header = el("div", "header");
  const headerMain = el("div", "header-main");
  const badgeRow = el("div", "badge-row");
  badgeRow.append(createShieldIcon(), document.createTextNode("Flamingo · Connection Access"));
  const titleEl = el("h2", "title", titleCase(apiId));
  const subtitleEl = el("p", "subtitle", `For ${databaseName}`);
  headerMain.append(badgeRow, titleEl, subtitleEl);

  const closeBtn = el("button", "close-btn", "×");
  closeBtn.type = "button";
  closeBtn.setAttribute("aria-label", "Close");

  header.append(headerMain, closeBtn);

  const bodyEl = el("div", "body");
  const footerEl = el("div", "footer");

  dialog.append(header, bodyEl, footerEl);
  backdrop.append(dialog);
  shadow.append(style, backdrop);
  document.body.append(host);

  let settled = false;
  let closing = false;
  let lastAccess: NormalizedAccess | null = null;
  let resolvePromise!: (status: PageApiStatus) => void;

  const promise = new Promise<PageApiStatus>((resolve) => {
    resolvePromise = resolve;
  });

  async function apiFetchJson<T>(url: string, init?: RequestInit): Promise<T> {
    const headers = new Headers(init?.headers);
    headers.set(SITE_REQUEST_HEADER, "1");
    if (init?.body && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }
    const res = await fetch(url, {
      ...init,
      credentials: "same-origin",
      headers,
    });
    if (!res.ok) await throwHttpError(res);
    return (await res.json()) as T;
  }

  async function fetchAccess(): Promise<NormalizedAccess> {
    const raw = await apiFetchJson<RawApiAccessResponse>(`${apiUrl}/access`);
    const normalized = normalizeAccess(raw, apiId, databaseName);
    lastAccess = normalized;
    titleEl.textContent = normalized.apiTitle;
    subtitleEl.textContent = `For ${normalized.databaseName}`;
    return normalized;
  }

  async function fetchLatestStatus(): Promise<PageApiStatus> {
    try {
      const data = await apiFetchJson<{ apis: PageApiStatus[] }>(`${apiBase}/apis`);
      const found = data.apis.find((a) => a.id === apiId);
      if (found) return found;
    } catch {
      // Fall back to last known snapshot so cancel/close never causes an unhandled rejection.
    }
    return fallbackStatus(apiId, lastAccess);
  }

  function cleanup(): void {
    document.removeEventListener("keydown", onKeyDown, true);
    host.remove();
    if (activeModal?.promise === promise) activeModal = null;
    previouslyFocused?.focus();
  }

  async function closeAndResolve(explicitStatus?: PageApiStatus): Promise<void> {
    if (settled || closing) return;
    closing = true;
    const status = explicitStatus ?? (await fetchLatestStatus());
    if (settled) return;
    settled = true;
    cleanup();
    resolvePromise(status);
  }

  function onKeyDown(event: KeyboardEvent): void {
    if (event.key === "Escape") {
      event.preventDefault();
      void closeAndResolve();
      return;
    }
    if (event.key === "Tab") {
      const focusables = [...shadow.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)];
      if (focusables.length === 0) return;
      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;
      const active = shadow.activeElement as HTMLElement | null;
      if (event.shiftKey) {
        if (!active || active === first || active === dialog) {
          event.preventDefault();
          last.focus();
        }
      } else if (active === last) {
        event.preventDefault();
        first.focus();
      }
    }
  }

  document.addEventListener("keydown", onKeyDown, true);
  closeBtn.addEventListener("click", () => void closeAndResolve());
  backdrop.addEventListener("click", (event) => {
    if (event.target === backdrop) void closeAndResolve();
  });

  activeModal = {
    key,
    promise,
    setAppearance: (pref) => applyAppearanceAttr(host, pref),
    dismiss: () => void closeAndResolve(),
  };

  function clearContent(): void {
    bodyEl.replaceChildren();
    footerEl.replaceChildren();
  }

  function appendAppNote(): void {
    if (!options.reason) return;
    const note = el("div", "note-box");
    note.append(el("span", "note-label", "App's note"), el("p", "note-text", options.reason));
    bodyEl.append(note);
  }

  function makeFooter(leftText: string, buttons: HTMLButtonElement[]): void {
    footerEl.replaceChildren();
    if (leftText) {
      footerEl.append(el("span", "footer-left", leftText));
    }
    const actions = el("div", "footer-actions");
    for (const btn of buttons) actions.append(btn);
    footerEl.append(actions);
  }

  function makeButton(
    label: string,
    variant: "primary" | "secondary" | "ghost",
    onClick: () => void | Promise<void>,
  ): HTMLButtonElement {
    const btn = el("button", `btn btn-${variant}`, label);
    btn.type = "button";
    btn.addEventListener("click", () => void onClick());
    return btn;
  }

  async function submitAdminRequest(
    button: HTMLButtonElement,
    statusContainer: HTMLElement,
    successText: string,
  ): Promise<void> {
    const original = button.textContent ?? "";
    button.disabled = true;
    button.textContent = "Sending request…";
    statusContainer.replaceChildren();
    try {
      await apiFetchJson(`${apiUrl}/request-admin`, {
        method: "POST",
        body: JSON.stringify(options.reason ? { reason: options.reason } : {}),
      });
      button.textContent = "Request sent";
      statusContainer.append(el("div", "callout success", successText));
    } catch (err) {
      button.disabled = false;
      button.textContent = original;
      statusContainer.append(el("div", "callout danger", errorMessage(err)));
    }
  }

  function renderLoading(message = "Checking connection access…"): void {
    clearContent();
    appendAppNote();
    const row = el("div", "loading-row");
    row.append(el("span", "spinner"), el("span", undefined, message));
    bodyEl.append(row);
    makeFooter("", [makeButton("Cancel", "ghost", () => closeAndResolve())]);
  }

  function renderFatalError(err: unknown): void {
    clearContent();
    appendAppNote();
    bodyEl.append(el("div", "callout danger", errorMessage(err)));
    makeFooter("", [
      makeButton("Close", "ghost", () => closeAndResolve()),
      makeButton("Retry", "primary", () => loadAndRoute()),
    ]);
  }

  function renderNeedsSetup(access: NormalizedAccess, notice?: string): void {
    clearContent();
    appendAppNote();
    bodyEl.append(
      el(
        "p",
        "copy",
        `Your organization needs a ${access.providerLabel} connection before ${access.databaseName} can use it.`,
      ),
    );
    const statusArea = el("div");
    if (notice) statusArea.append(el("div", "callout", notice));
    bodyEl.append(statusArea);

    const cancelBtn = makeButton("Cancel", "ghost", () => closeAndResolve());
    if (access.canSetup) {
      const checkBtn = makeButton("Check again", "secondary", async () => {
        checkBtn.disabled = true;
        checkBtn.textContent = "Checking…";
        try {
          const next = await fetchAccess();
          if (next.grantState === "needs_setup") {
            renderNeedsSetup(
              next,
              "Still waiting for the connection to be set up. Complete setup in the other tab, then check again.",
            );
          } else {
            await routeAccess(next, { autoFinishReady: true });
          }
        } catch (err) {
          renderFatalError(err);
        }
      });
      const setupBtn = makeButton("Open Connections Setup", "primary", () => {
        window.open(safeSetupUrl(access.setupUrl), "flamingo-connections-setup", "noopener,noreferrer");
        statusArea.replaceChildren(
          el(
            "div",
            "callout",
            "Connections Setup opened in another tab. Return here and click “Check again” once created.",
          ),
        );
      });
      makeFooter("", [cancelBtn, checkBtn, setupBtn]);
      setupBtn.focus();
    } else {
      const requestBtn = makeButton("Request setup from org admin", "primary", () =>
        submitAdminRequest(requestBtn, statusArea, "Admins notified in Inbox"),
      );
      makeFooter("", [cancelBtn, requestBtn]);
      requestBtn.focus();
    }
  }

  function renderNeedsGrant(access: NormalizedAccess): void {
    clearContent();
    appendAppNote();
    bodyEl.append(
      el(
        "p",
        "copy",
        `${access.databaseName} is asking to use your organization's ${access.providerLabel} connection.`,
      ),
    );

    const card = el("div", "card");
    if (access.connectionName) {
      const row = el("div", "meta-row");
      row.append(el("span", "meta-label", "Connection"));
      const pills = el("div", "pills");
      pills.append(el("span", "pill", access.connectionName));
      row.append(pills);
      card.append(row);
    }
    if (access.hosts.length > 0) {
      const row = el("div", "meta-row");
      row.append(el("span", "meta-label", "Target hosts"));
      const pills = el("div", "pills");
      for (const host of access.hosts) pills.append(el("span", "pill", host));
      row.append(pills);
      card.append(row);
    }
    if (access.scopes.length > 0) {
      const row = el("div", "meta-row");
      row.append(el("span", "meta-label", "Requested scopes"));
      const pills = el("div", "pills");
      for (const scope of access.scopes) pills.append(el("span", "pill", scope));
      row.append(pills);
      card.append(row);
    }
    if (card.childElementCount > 0) bodyEl.append(card);

    let automatedCheckbox: HTMLInputElement | null = null;
    if (access.canApprove) {
      const label = el("label", "checkbox-row");
      automatedCheckbox = document.createElement("input");
      automatedCheckbox.type = "checkbox";
      automatedCheckbox.checked = access.requestedAutomation;
      const textWrap = el("div", "checkbox-text");
      textWrap.append(
        el("span", "checkbox-title", "Allow automated access (server bindings)"),
        el(
          "span",
          "checkbox-desc",
          "Permits stored server bindings in this database to use this connection.",
        ),
      );
      label.append(automatedCheckbox, textWrap);
      bodyEl.append(label);
    }

    const statusArea = el("div");
    bodyEl.append(statusArea);

    const cancelBtn = makeButton("Cancel", "ghost", () => closeAndResolve());
    if (access.canApprove) {
      const approveBtn = makeButton("Approve access", "primary", async () => {
        approveBtn.disabled = true;
        approveBtn.textContent = "Approving…";
        statusArea.replaceChildren();
        try {
          await apiFetchJson(`${apiUrl}/approve`, {
            method: "POST",
            body: JSON.stringify({ automated: Boolean(automatedCheckbox?.checked) }),
          });
          const next = await fetchAccess();
          await routeAccess(next, { autoFinishReady: true });
        } catch (err) {
          approveBtn.disabled = false;
          approveBtn.textContent = "Approve access";
          statusArea.append(el("div", "callout danger", errorMessage(err)));
        }
      });
      makeFooter("", [cancelBtn, approveBtn]);
      approveBtn.focus();
    } else {
      const requestBtn = makeButton("Request approval from maintainer", "primary", () =>
        submitAdminRequest(requestBtn, statusArea, "Maintainers notified in Inbox"),
      );
      makeFooter("", [cancelBtn, requestBtn]);
      requestBtn.focus();
    }
  }

  function renderNeedsConnect(access: NormalizedAccess, notice?: string): void {
    clearContent();
    appendAppNote();
    bodyEl.append(
      el(
        "p",
        "copy",
        `Sign in to your ${access.providerLabel} account so ${access.databaseName} can make requests on your behalf.`,
      ),
    );
    const statusArea = el("div");
    if (notice) statusArea.append(el("div", "callout", notice));
    bodyEl.append(statusArea);

    const cancelBtn = makeButton("Cancel", "ghost", () => closeAndResolve());
    const connectBtn = makeButton(`Connect your ${access.providerLabel} account`, "primary", async () => {
      connectBtn.disabled = true;
      connectBtn.textContent = "Waiting for sign-in…";
      statusArea.replaceChildren(
        el("div", "callout", "Complete sign-in in the popup window to continue."),
      );
      try {
        // Triggered directly from this click handler inside the trusted Shell frame.
        await connectPopup();
        const next = await fetchAccess();
        if (next.grantState === "needs_connect") {
          renderNeedsConnect(next, "Sign-in was not completed. Try again when you're ready.");
        } else {
          await routeAccess(next, { autoFinishReady: true });
        }
      } catch (err) {
        connectBtn.disabled = false;
        connectBtn.textContent = `Connect your ${access.providerLabel} account`;
        statusArea.replaceChildren(el("div", "callout danger", errorMessage(err)));
      }
    });
    makeFooter("", [cancelBtn, connectBtn]);
    connectBtn.focus();
  }

  function renderReadySummary(access: NormalizedAccess): void {
    clearContent();
    appendAppNote();
    const summaryText = access.accountLabel
      ? `Connected to ${access.providerLabel} as ${access.accountLabel}.`
      : `${access.providerLabel} access is active for ${access.databaseName}.`;
    bodyEl.append(el("div", "callout success", summaryText));

    if (access.resources.length > 0) {
      const card = el("div", "card");
      card.append(el("span", "meta-label", "Approved resources"));
      const list = el("div", "resource-list");
      for (const r of access.resources) {
        const row = el("div", "resource-item readonly");
        const meta = el("div", "resource-meta");
        meta.append(el("span", "resource-label", r.label));
        if (r.subtitle || r.id !== r.label) {
          meta.append(el("span", "resource-sub", r.subtitle || r.id));
        }
        row.append(meta, el("span", "tag", r.kind));
        list.append(row);
      }
      card.append(list);
      bodyEl.append(card);
    }

    if (access.availableResourceTypes.length > 0) {
      const typeActions = el("div", "type-actions");
      for (const rt of access.availableResourceTypes) {
        const desc = describeResourceKind(rt.kind, rt);
        const btn = makeButton(`Choose specific ${desc.label}`, "secondary", () =>
          openResourcePicker(access, rt.kind, true),
        );
        typeActions.append(btn);
      }
      bodyEl.append(typeActions);
    }

    const doneBtn = makeButton("Done", "primary", () => closeAndResolve());
    makeFooter("", [doneBtn]);
    doneBtn.focus();
  }

  async function openResourcePicker(
    access: NormalizedAccess,
    kind: string,
    multiple: boolean,
  ): Promise<void> {
    const rtMeta = access.availableResourceTypes.find((t) => t.kind === kind);
    const kindDesc = describeResourceKind(kind, rtMeta, options.resource?.label);

    // Read-only view when viewer cannot edit resources.
    if (!access.canEditResources) {
      clearContent();
      appendAppNote();
      bodyEl.append(
        el(
          "div",
          "callout",
          "Only the items you select will be shared with this app. Flamingo enforces this limit on every request.",
        ),
      );
      const currentForKind = access.resources.filter((r) => r.kind === kind);
      if (currentForKind.length > 0) {
        const list = el("div", "resource-list");
        for (const item of currentForKind) {
          const row = el("div", "resource-item readonly");
          const meta = el("div", "resource-meta");
          meta.append(el("span", "resource-label", item.label));
          if (item.subtitle || item.id !== item.label) {
            meta.append(el("span", "resource-sub", item.subtitle || item.id));
          }
          row.append(meta, el("span", "tag", "Allowed"));
          list.append(row);
        }
        bodyEl.append(list);
      } else {
        bodyEl.append(
          el("div", "empty-state", `No ${kindDesc.pluralLabel} are approved for this app yet.`),
        );
      }
      const statusArea = el("div");
      bodyEl.append(statusArea);

      const closeButton = makeButton("Close", "ghost", () => closeAndResolve());
      const reqBtn = makeButton("Request access change from admin", "primary", () =>
        submitAdminRequest(reqBtn, statusArea, "Admins notified in Inbox"),
      );
      makeFooter("", [closeButton, reqBtn]);
      reqBtn.focus();
      return;
    }

    // Editable picker: load discovered resources first.
    renderLoading(`Loading ${kindDesc.pluralLabel}…`);

    let items: DiscoveredItem[] = [];
    let discoveryError: string | null = null;
    const selectedMap = new Map<string, GrantedResource>();

    // Seed with currently granted resources for this kind.
    for (const existing of access.resources) {
      if (existing.kind === kind) {
        selectedMap.set(existing.id, existing);
      }
    }

    try {
      const data = await apiFetchJson<RawResourcesResponse | DiscoveredItem[]>(
        `${apiUrl}/resources?kind=${encodeURIComponent(kind)}`,
      );
      const rawItems = Array.isArray(data)
        ? data
        : (data.items ?? data.resources ?? data.options ?? []);
      items = rawItems
        .filter((item): item is DiscoveredItem => Boolean(item && typeof item.id === "string"))
        .map((item) => ({
          id: item.id,
          label: item.label || item.id,
          ...(item.subtitle ? { subtitle: item.subtitle } : {}),
          ...(item.meta ? { meta: item.meta } : {}),
          ...(item.selected ? { selected: true } : {}),
        }));

      const rawSelected = Array.isArray(data) ? [] : [...(data.selected ?? []), ...(data.granted ?? [])];
      for (const entry of rawSelected) {
        if (typeof entry === "string") {
          const match = items.find((i) => i.id === entry);
          selectedMap.set(entry, {
            kind,
            id: entry,
            label: match?.label ?? entry,
            ...(match?.subtitle ? { subtitle: match.subtitle } : {}),
            ...(match?.meta ? { meta: match.meta } : {}),
          });
        } else if (entry && typeof entry.id === "string") {
          selectedMap.set(entry.id, {
            kind,
            id: entry.id,
            label: entry.label || entry.id,
            ...(entry.subtitle ? { subtitle: entry.subtitle } : {}),
            ...(entry.meta ? { meta: entry.meta } : {}),
          });
        }
      }
      for (const item of items) {
        if (item.selected) {
          selectedMap.set(item.id, {
            kind,
            id: item.id,
            label: item.label,
            ...(item.subtitle ? { subtitle: item.subtitle } : {}),
            ...(item.meta ? { meta: item.meta } : {}),
          });
        }
      }
    } catch (err) {
      discoveryError = errorMessage(err);
    }

    if (settled || closing) return;

    // Ensure any already-granted item not returned by discovery is still visible and selectable.
    const itemById = new Map(items.map((i) => [i.id, i]));
    const pinnedItems: DiscoveredItem[] = [];
    for (const [id, granted] of selectedMap) {
      if (!itemById.has(id)) {
        const synthetic: DiscoveredItem = {
          id: granted.id,
          label: granted.label,
          ...(granted.subtitle ? { subtitle: granted.subtitle } : {}),
          ...(granted.meta ? { meta: granted.meta } : {}),
          selected: true,
        };
        pinnedItems.push(synthetic);
        itemById.set(id, synthetic);
      }
    }
    if (pinnedItems.length > 0) {
      items = [...pinnedItems, ...items];
    }

    // In single-select mode, keep at most one initial selection.
    if (!multiple && selectedMap.size > 1) {
      const first = selectedMap.entries().next().value;
      selectedMap.clear();
      if (first) selectedMap.set(first[0], first[1]);
    }

    clearContent();
    appendAppNote();

    // Trust callout
    bodyEl.append(
      el(
        "div",
        "callout",
        "Only the items you select will be shared with this app. Flamingo enforces this limit on every request.",
      ),
    );

    const statusArea = el("div");
    if (discoveryError) {
      const errBox = el("div", "callout danger", discoveryError);
      statusArea.append(errBox);
    }
    bodyEl.append(statusArea);

    // Search filter (only when there are items to filter)
    let filterQuery = "";
    const searchInput = el("input", "search-input");
    searchInput.type = "search";
    searchInput.placeholder = `Filter ${kindDesc.pluralLabel}…`;
    searchInput.setAttribute("aria-label", `Filter ${kindDesc.pluralLabel}`);
    if (items.length > 0) {
      bodyEl.append(searchInput);
    }

    const listEl = el("div", "resource-list");
    listEl.setAttribute("role", multiple ? "group" : "radiogroup");
    listEl.setAttribute("aria-label", `Select ${kindDesc.pluralLabel}`);
    bodyEl.append(listEl);

    const cancelBtn = makeButton("Cancel", "ghost", () => closeAndResolve());
    const retryBtn = discoveryError
      ? makeButton("Retry", "secondary", () => openResourcePicker(access, kind, multiple))
      : null;

    const allowBtn = makeButton("Allow selected", "primary", async () => {
      const selectedList = [...selectedMap.values()];
      allowBtn.disabled = true;
      allowBtn.textContent = "Saving…";
      statusArea.replaceChildren();
      try {
        await apiFetchJson(`${apiUrl}/resources`, {
          method: "PUT",
          body: JSON.stringify({ kind, resources: selectedList }),
        });
        await closeAndResolve();
      } catch (err) {
        allowBtn.textContent = "Allow selected";
        updateFooter();
        statusArea.append(el("div", "callout danger", errorMessage(err)));
      }
    });

    const footerCount = el("span", "footer-left");

    function updateFooter(): void {
      const count = selectedMap.size;
      const allowEmpty = options.resource?.required === false;
      allowBtn.disabled = !allowEmpty && count === 0;
      footerCount.textContent =
        count === 0
          ? "None selected"
          : count === 1
            ? "1 selected"
            : `${count} selected`;
    }

    function toggleItem(item: DiscoveredItem): void {
      if (multiple) {
        if (selectedMap.has(item.id)) {
          selectedMap.delete(item.id);
        } else {
          selectedMap.set(item.id, {
            kind,
            id: item.id,
            label: item.label,
            ...(item.subtitle ? { subtitle: item.subtitle } : {}),
            ...(item.meta ? { meta: item.meta } : {}),
          });
        }
      } else {
        selectedMap.clear();
        selectedMap.set(item.id, {
          kind,
          id: item.id,
          label: item.label,
          ...(item.subtitle ? { subtitle: item.subtitle } : {}),
          ...(item.meta ? { meta: item.meta } : {}),
        });
      }
      renderList();
      updateFooter();
    }

    function renderList(): void {
      listEl.replaceChildren();
      const q = filterQuery.trim().toLowerCase();
      const visible = q
        ? items.filter(
            (item) =>
              item.label.toLowerCase().includes(q) ||
              item.id.toLowerCase().includes(q) ||
              (item.subtitle && item.subtitle.toLowerCase().includes(q)),
          )
        : items;

      if (visible.length === 0) {
        const msg =
          items.length === 0
            ? discoveryError
              ? `Could not list ${kindDesc.pluralLabel}. Enter a ${kindDesc.label} ID manually below.`
              : `No ${kindDesc.pluralLabel} found. Enter a ${kindDesc.label} ID manually below.`
            : `No ${kindDesc.pluralLabel} match “${filterQuery.trim()}”.`;
        listEl.append(el("div", "empty-state", msg));
        return;
      }

      for (const item of visible) {
        const isSelected = selectedMap.has(item.id);
        const row = el("button", "resource-item");
        row.type = "button";
        row.setAttribute("role", multiple ? "checkbox" : "radio");
        row.setAttribute("aria-checked", isSelected ? "true" : "false");

        const indicator = el("span", `indicator ${multiple ? "checkbox" : "radio"}`);
        const mark = el("span", "indicator-mark", multiple ? "✓" : "");
        indicator.append(mark);

        const meta = el("div", "resource-meta");
        meta.append(el("span", "resource-label", item.label));
        const subText = item.subtitle || (item.id !== item.label ? item.id : "");
        if (subText) meta.append(el("span", "resource-sub", subText));

        row.append(indicator, meta);
        row.addEventListener("click", () => toggleItem(item));
        listEl.append(row);
      }
    }

    searchInput.addEventListener("input", () => {
      filterQuery = searchInput.value;
      renderList();
    });

    // Manual resource ID fallback when discovery fails or returns empty.
    if (discoveryError || items.length === 0) {
      const manualBox = el("div", "manual-box");
      manualBox.append(el("span", "meta-label", `Add ${kindDesc.label} manually`));
      const row = el("div", "manual-row");
      const manualInput = el("input", "text-input");
      manualInput.type = "text";
      manualInput.placeholder = kindDesc.placeholder;
      manualInput.setAttribute("aria-label", `${kindDesc.label} ID`);

      const addManual = () => {
        const value = manualInput.value.trim();
        if (!value) return;
        let existing = items.find((i) => i.id === value);
        if (!existing) {
          existing = { id: value, label: value };
          items.unshift(existing);
        }
        if (!multiple) selectedMap.clear();
        selectedMap.set(existing.id, { kind, id: existing.id, label: existing.label });
        manualInput.value = "";
        renderList();
        updateFooter();
      };

      manualInput.addEventListener("keydown", (event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          addManual();
        }
      });

      const addBtn = makeButton("Add", "secondary", addManual);
      row.append(manualInput, addBtn);
      manualBox.append(row);
      bodyEl.append(manualBox);
    }

    renderList();
    updateFooter();

    footerEl.replaceChildren(footerCount);
    const actions = el("div", "footer-actions");
    actions.append(cancelBtn);
    if (retryBtn) actions.append(retryBtn);
    actions.append(allowBtn);
    footerEl.append(actions);

    if (items.length > 0) {
      searchInput.focus();
    } else {
      const manualInput = bodyEl.querySelector<HTMLInputElement>(".text-input");
      (manualInput ?? allowBtn).focus();
    }
  }

  async function routeAccess(
    access: NormalizedAccess,
    opts: { autoFinishReady: boolean },
  ): Promise<void> {
    if (settled || closing) return;
    switch (access.grantState) {
      case "needs_setup":
        renderNeedsSetup(access);
        return;
      case "needs_grant":
        renderNeedsGrant(access);
        return;
      case "needs_connect":
        renderNeedsConnect(access);
        return;
      case "needs_resource": {
        const kind =
          options.resource?.kind ?? access.availableResourceTypes[0]?.kind ?? "resource";
        await openResourcePicker(access, kind, Boolean(options.resource?.multiple));
        return;
      }
      case "ready": {
        const requestedKind = options.resource?.kind;
        if (requestedKind) {
          await openResourcePicker(access, requestedKind, Boolean(options.resource?.multiple));
          return;
        }
        if (opts.autoFinishReady) {
          await closeAndResolve();
          return;
        }
        renderReadySummary(access);
        return;
      }
    }
  }

  async function loadAndRoute(): Promise<void> {
    renderLoading();
    try {
      const access = await fetchAccess();
      await routeAccess(access, { autoFinishReady: false });
    } catch (err) {
      if (!settled && !closing) renderFatalError(err);
    }
  }

  dialog.focus();
  void loadAndRoute();

  return promise;
}
