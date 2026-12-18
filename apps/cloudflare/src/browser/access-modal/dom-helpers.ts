import {
  toFlamingoError,
  type ApiAccessContext,
  type ApiAccessRequestOptions,
  type ApiAccessResourceTypeInfo,
  type PageApiStatus,
} from "@flamingo/protocol";
import type { AccessModalApiClient } from "./api-client.ts";

export interface SanitizedOptions {
  reason?: string;
  resource?: {
    kind: string;
    multiple: boolean;
  };
}

export interface ModalViewContext {
  readonly databaseName: string;
  readonly options: SanitizedOptions;
  readonly api: AccessModalApiClient;
  readonly bodyEl: HTMLDivElement;
  readonly footerEl: HTMLDivElement;
  readonly connectPopup: () => Promise<void>;
  isClosed(): boolean;
  clearContent(): void;
  appendAppNote(): void;
  makeFooter(leftText: string, buttons: HTMLButtonElement[]): void;
  fetchAccess(): Promise<ApiAccessContext>;
  closeAndResolve(explicitStatus?: PageApiStatus): Promise<void>;
  submitAdminRequest(
    button: HTMLButtonElement,
    statusContainer: HTMLElement,
    successText: string,
  ): Promise<void>;
  renderLoading(message?: string): void;
  renderFatalError(err: unknown): void;
  openResourcePicker(access: ApiAccessContext, kind: string, multiple: boolean): Promise<void>;
  routeAccess(access: ApiAccessContext, opts: { autoFinishReady: boolean }): Promise<void>;
  loadAndRoute(): Promise<void>;
}

const ENFORCED_CALLOUT =
  "Only the items you select will be shared with this app. Flamingo enforces this limit on every request.";
const ADVISORY_CALLOUT =
  "Flamingo stores your selection so this app knows which items to focus on. Requests to this provider are still governed by the connection's host and scope rules.";

export function enforcementCalloutText(enforced: boolean): string {
  return enforced ? ENFORCED_CALLOUT : ADVISORY_CALLOUT;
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
  s3_bucket: { label: "S3 bucket", pluralLabel: "S3 buckets", placeholder: "my-bucket-name" },
  bucket: { label: "S3 bucket", pluralLabel: "S3 buckets", placeholder: "my-bucket-name" },
  region: { label: "AWS region", pluralLabel: "AWS regions", placeholder: "us-east-1" },
  calendar: { label: "calendar", pluralLabel: "calendars", placeholder: "primary or calendar ID" },
  channel: { label: "channel", pluralLabel: "channels", placeholder: "C01234567" },
  project: { label: "project", pluralLabel: "projects", placeholder: "Project ID" },
  team: { label: "team", pluralLabel: "teams", placeholder: "Team ID" },
  workspace: { label: "workspace", pluralLabel: "workspaces", placeholder: "Workspace ID" },
};

export const FOCUSABLE_SELECTOR =
  'button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function sanitizeOptions(raw?: ApiAccessRequestOptions): SanitizedOptions {
  if (!raw || typeof raw !== "object") return {};
  const result: SanitizedOptions = {};
  if (typeof raw.reason === "string") {
    const trimmed = raw.reason.trim().slice(0, 240);
    if (trimmed) result.reason = trimmed;
  }
  if (raw.resource && typeof raw.resource === "object" && typeof raw.resource.kind === "string") {
    const kind = raw.resource.kind.trim().slice(0, 64);
    if (kind) {
      // Ignore untrusted page-supplied `label` and `required` so pages can never spoof
      // Flamingo's catalog chrome or bypass the minimum-selection requirement.
      result.resource = {
        kind,
        multiple: Boolean(raw.resource.multiple),
      };
    }
  }
  return result;
}

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function makeButton(
  label: string,
  variant: "primary" | "secondary" | "ghost",
  onClick: () => void | Promise<void>,
): HTMLButtonElement {
  const btn = el("button", `btn btn-${variant}`, label);
  btn.type = "button";
  btn.addEventListener("click", () => void onClick());
  return btn;
}

export function createShieldIcon(): SVGSVGElement {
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

export function titleCase(value: string): string {
  return value
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((part) => part[0]!.toUpperCase() + part.slice(1))
    .join(" ");
}

export function describeResourceKind(
  kind: string,
  meta?: Pick<ApiAccessResourceTypeInfo, "label" | "pluralLabel">,
): {
  label: string;
  pluralLabel: string;
  placeholder: string;
} {
  const known = RESOURCE_LABELS[kind.toLowerCase()];
  const label = meta?.label || known?.label || kind;
  const pluralLabel = meta?.pluralLabel || known?.pluralLabel || `${label}s`;
  const placeholder = known?.placeholder || `Enter ${label} ID`;
  return { label, pluralLabel, placeholder };
}

export function providerDisplayName(access: ApiAccessContext): string {
  if (access.providerName && access.providerName.trim()) return access.providerName.trim();
  if (access.provider) {
    return PROVIDER_DISPLAY_NAMES[access.provider.toLowerCase()] ?? titleCase(access.provider);
  }
  if (access.apiName && access.apiName.trim()) return access.apiName.trim();
  if (access.connectionName && access.connectionName.trim()) return titleCase(access.connectionName.trim());
  return titleCase(access.apiId);
}

export function apiDisplayTitle(access: ApiAccessContext): string {
  return (access.apiName && access.apiName.trim()) || providerDisplayName(access);
}

export function dbDisplayTitle(access: ApiAccessContext, fallbackDbName: string): string {
  return access.databaseTitle.trim() || fallbackDbName;
}

export function safeSetupUrl(raw: string): string {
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

export function fallbackStatus(apiId: string, access: ApiAccessContext | null): PageApiStatus {
  return {
    id: apiId,
    ...(access?.provider ? { provider: access.provider } : {}),
    name: access?.apiName ?? null,
    hosts: access?.hosts ?? [],
    auth: access?.auth ?? "connection",
    tokens: access?.tokens ?? null,
    connected: access?.connected ?? null,
    connectUrl: access?.connectUrl ?? null,
    connectionName: access?.connectionName ?? null,
    grantState: access?.grantState ?? "needs_setup",
    resources: access?.resources ?? [],
    availableResourceTypes: access?.availableResourceTypes.map((t) => t.kind) ?? [],
  };
}

export function errorMessage(err: unknown): string {
  const flg = toFlamingoError(err);
  return flg.hint ? `${flg.message} ${flg.hint}` : flg.message;
}
