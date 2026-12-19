import type { PageApiStatus } from "@flamingo/protocol";
import { SITE_REQUEST_HEADER } from "../../sites/shell-config.ts";
import { appendNodes, CHROME_ICONS, chromeIcon, el } from "./dom.ts";

export type ConnectionStatusTone = "personal" | "org" | "action" | "setup";

export interface ApiConnectionPresentation {
  displayName: string;
  badgeText: "Connected (Personal)" | "Connected (Org)" | "Sign in required" | "Setup needed";
  tone: ConnectionStatusTone;
  actionKind: "connect" | "personal-token" | "disconnect" | "none";
  actionLabel: "Connect" | "Use personal token" | "Disconnect" | null;
}

export interface ConnectionsPopoverOptions {
  apisUrl: string;
  onOpenApiAccess: (apiId: string) => Promise<PageApiStatus | void>;
  onWillOpen?: () => void;
  fetcher?: typeof fetch;
}

export interface ConnectionsPopoverHandle {
  triggerBtn: HTMLButtonElement;
  popover: HTMLDivElement;
  isOpen(): boolean;
  close(): void;
}

const CACHE_TTL_MS = 5_000;
const REQUEST_HEADERS = { [SITE_REQUEST_HEADER]: "1", "Cache-Control": "no-store" } as const;

/** Classify a `PageApiStatus` into a concise badge and primary action for the Shell popover. */
export function describeApiConnection(api: PageApiStatus): ApiConnectionPresentation {
  const displayName = api.name?.trim() || api.id;
  if (api.grantState === "needs_connect" || (api.auth === "oauth2" && api.connected === false)) {
    return { displayName, badgeText: "Sign in required", tone: "action", actionKind: "connect", actionLabel: "Connect" };
  }
  if (api.grantState === "needs_setup" || api.grantState === "needs_grant" || api.needsGrant) {
    return { displayName, badgeText: "Setup needed", tone: "setup", actionKind: "personal-token", actionLabel: "Use personal token" };
  }
  if (api.tokens === "viewer" && api.connected === true) {
    return { displayName, badgeText: "Connected (Personal)", tone: "personal", actionKind: "disconnect", actionLabel: "Disconnect" };
  }
  return { displayName, badgeText: "Connected (Org)", tone: "org", actionKind: "none", actionLabel: null };
}

async function readErrorMessage(res: Response, fallback: string): Promise<string> {
  try {
    const body = (await res.json()) as { message?: unknown; hint?: unknown } | null;
    if (body && typeof body.message === "string" && body.message.trim()) {
      const hint = typeof body.hint === "string" && body.hint.trim() ? ` ${body.hint.trim()}` : "";
      return `${body.message.trim()}${hint}`;
    }
  } catch {
    // Ignore non-JSON error responses.
  }
  return fallback;
}

function createSettingsLink(label: string): HTMLAnchorElement {
  const link = el("a", "conn-settings-link", label);
  link.href = "/settings/connections";
  link.target = "_blank";
  link.rel = "noopener";
  return link;
}

const toErrorText = (err: unknown, fallback: string) =>
  err instanceof Error && err.message ? err.message : fallback;

/** Lazy-loaded Shadow DOM popover showing declared API connections and 1-click connect/disconnect controls. */
export function createConnectionsPopover(opts: ConnectionsPopoverOptions): ConnectionsPopoverHandle {
  const doFetch = opts.fetcher ?? globalThis.fetch.bind(globalThis);
  const triggerBtn = el("button", "conn-btn");
  triggerBtn.type = "button";
  triggerBtn.title = "API connections";
  triggerBtn.setAttribute("aria-label", "API connections");
  triggerBtn.setAttribute("aria-haspopup", "dialog");
  triggerBtn.setAttribute("aria-expanded", "false");
  appendNodes(triggerBtn, chromeIcon(CHROME_ICONS.plug, 13), el("span", "conn-text", "Connections"));

  const popover = el("div", "popover conn-popover");
  popover.setAttribute("role", "dialog");
  popover.setAttribute("aria-label", "API connections");
  popover.tabIndex = -1;

  let open = false, loading = false, accessModalOpen = false;
  let errorText: string | null = null;
  let apis: PageApiStatus[] | null = null;
  let fetchedAt = 0, requestSeq = 0;
  const busyIds = new Set<string>();

  const setOpen = (next: boolean) => {
    if (next === open) return;
    if (next) opts.onWillOpen?.();
    open = next;
    popover.classList.toggle("open", open);
    triggerBtn.classList.toggle("active", open);
    triggerBtn.setAttribute("aria-expanded", open ? "true" : "false");
    if (open) {
      if (apis === null || Date.now() - fetchedAt > CACHE_TTL_MS) void load(false);
      else render();
      popover.focus({ preventScroll: true });
    }
  };

  async function load(force: boolean): Promise<void> {
    if (!force && loading) return;
    const seq = ++requestSeq;
    loading = true;
    errorText = null;
    render();
    try {
      const res = await doFetch(opts.apisUrl, { headers: REQUEST_HEADERS });
      if (!res.ok) throw new Error(await readErrorMessage(res, `Could not load connections (HTTP ${res.status}).`));
      const payload = (await res.json()) as { apis?: unknown } | null;
      if (seq !== requestSeq) return;
      apis = Array.isArray(payload?.apis) ? (payload.apis as PageApiStatus[]) : [];
      fetchedAt = Date.now();
    } catch (err) {
      if (seq !== requestSeq) return;
      errorText = toErrorText(err, "Could not load API connections.");
    } finally {
      if (seq === requestSeq) {
        loading = false;
        render();
      }
    }
  }

  async function handleOpenAccess(apiId: string): Promise<void> {
    if (busyIds.has(apiId)) return;
    busyIds.add(apiId);
    accessModalOpen = true;
    errorText = null;
    render();
    let succeeded = false;
    try {
      await opts.onOpenApiAccess(apiId);
      fetchedAt = 0;
      succeeded = true;
    } catch (err) {
      errorText = toErrorText(err, "Could not open connection access dialog.");
    } finally {
      busyIds.delete(apiId);
      accessModalOpen = false;
      if (open && succeeded) void load(true);
      else render();
    }
  }

  async function handleDisconnect(apiId: string): Promise<void> {
    if (busyIds.has(apiId)) return;
    busyIds.add(apiId);
    errorText = null;
    render();
    try {
      const res = await doFetch(`${opts.apisUrl}/${encodeURIComponent(apiId)}/connection`, {
        method: "DELETE",
        headers: REQUEST_HEADERS,
      });
      if (!res.ok) throw new Error(await readErrorMessage(res, `Could not disconnect (HTTP ${res.status}).`));
      fetchedAt = 0;
      busyIds.delete(apiId);
      await load(true);
    } catch (err) {
      busyIds.delete(apiId);
      errorText = toErrorText(err, "Could not disconnect this connection.");
      render();
    }
  }

  function render(): void {
    popover.replaceChildren();
    appendNodes(popover, el("div", "pop-title", "API Connections"));
    if (errorText) appendNodes(popover, el("div", "conn-error", errorText));
    if (loading && apis === null) {
      const row = el("div", "conn-loading");
      appendNodes(row, el("span", "conn-spinner"), el("span", undefined, "Loading connections…"));
      appendNodes(popover, row);
      return;
    }
    if (apis === null) {
      const retry = el("button", "conn-action", "Retry");
      retry.type = "button";
      retry.addEventListener("click", () => void load(true));
      const empty = el("div", "conn-empty");
      appendNodes(empty, retry);
      appendNodes(popover, empty);
      return;
    }
    if (apis.length === 0) {
      const empty = el("div", "conn-empty");
      appendNodes(
        empty,
        el("p", "conn-empty-text", "This app doesn't use any outside API connections."),
        createSettingsLink("Manage connections in Settings"),
      );
      appendNodes(popover, empty);
      return;
    }
    const list = el("div", "conn-list");
    for (const api of apis) {
      const info = describeApiConnection(api);
      const item = el("div", "conn-item");
      const meta = el("div", "conn-meta");
      const nameRow = el("div", "conn-name-row");
      appendNodes(nameRow, el("span", "conn-name", info.displayName), el("span", `conn-badge ${info.tone}`, info.badgeText));
      appendNodes(meta, nameRow);
      if (api.hosts.length > 0) appendNodes(meta, el("span", "conn-hosts", api.hosts.join(", ")));
      appendNodes(item, meta);
      if (info.actionKind !== "none" && info.actionLabel) {
        const busy = busyIds.has(api.id);
        const btn = el(
          "button",
          info.actionKind === "disconnect" ? "conn-action danger" : "conn-action primary",
          busy ? (info.actionKind === "disconnect" ? "Disconnecting…" : "Opening…") : info.actionLabel,
        );
        btn.type = "button";
        btn.disabled = busy;
        btn.addEventListener("click", () => void (info.actionKind === "disconnect" ? handleDisconnect(api.id) : handleOpenAccess(api.id)));
        appendNodes(item, btn);
      }
      appendNodes(list, item);
    }
    const footer = el("div", "conn-footer");
    appendNodes(footer, createSettingsLink("Settings → Connections"));
    appendNodes(popover, list, footer);
  }

  triggerBtn.addEventListener("click", (ev) => { ev.stopPropagation(); setOpen(!open); });
  popover.addEventListener("click", (ev) => ev.stopPropagation());
  document.addEventListener("click", () => { if (open && !accessModalOpen) setOpen(false); });
  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && open && !accessModalOpen) {
      ev.preventDefault();
      setOpen(false);
      triggerBtn.focus();
    }
  });

  return { triggerBtn, popover, isOpen: () => open, close: () => setOpen(false) };
}
