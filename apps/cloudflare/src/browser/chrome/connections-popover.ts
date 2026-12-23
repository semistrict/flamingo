import type { PageApiStatus, ThemeAppearance } from "@flamingo/protocol";
import { SITE_REQUEST_HEADER } from "../../sites/shell-config.ts";
import { appendNodes, CHROME_ICONS, chromeIcon, el } from "./dom.ts";

export type ConnectionStatusTone = "personal" | "org" | "action" | "setup";

export type ConnectionActionKind = "connect" | "personal-token" | "setup" | "disconnect" | "none";

export interface ApiConnectionSecondaryAction {
  kind: "personal-token";
  label: "Personal token";
}

export interface ApiConnectionPresentation {
  displayName: string;
  badgeText:
    | "Connected (Personal)"
    | "Connected (Org OAuth)"
    | "Connected (Org)"
    | "Sign in required"
    | "Setup needed";
  tone: ConnectionStatusTone;
  actionKind: ConnectionActionKind;
  actionLabel: "Connect" | "Use personal token" | "Setup" | "Request access" | "Disconnect" | null;
  secondaryAction?: ApiConnectionSecondaryAction;
}

export interface ConnectionsSectionOptions {
  apisUrl: string;
  onOpenApiAccess: (apiId: string) => Promise<PageApiStatus | void>;
  onDisconnectApi?: (apiId: string) => Promise<void>;
  fetcher?: typeof fetch;
}

export interface ConnectionsSectionHandle {
  element: HTMLDivElement;
  onMenuOpen(): void;
  isAccessModalOpen(): boolean;
}

export interface PageMenuPopoverOptions {
  databaseId: string;
  appearancePreference?: ThemeAppearance;
  onSetAppearance?: (appearance: ThemeAppearance) => void;
  onToggleAppearance?: () => void;
  viewAsMember?: boolean;
  onToggleViewAsMember?: () => void;
  apisUrl?: string;
  onOpenApiAccess?: (apiId: string) => Promise<PageApiStatus | void>;
  onDisconnectApi?: (apiId: string) => Promise<void>;
  onWillOpen?: () => void;
  onOpenChange?: (open: boolean) => void;
  fetcher?: typeof fetch;
}

export interface PageMenuPopoverHandle {
  triggerBtn: HTMLButtonElement;
  popover: HTMLDivElement;
  isOpen(): boolean;
  close(): void;
  setAppearance(appearance: ThemeAppearance): void;
}

const CACHE_TTL_MS = 5_000;
const REQUEST_HEADERS = { [SITE_REQUEST_HEADER]: "1", "Cache-Control": "no-store" } as const;

const APPEARANCE_OPTIONS: ReadonlyArray<{
  mode: ThemeAppearance;
  label: string;
  icon: readonly string[];
}> = [
  { mode: "system", label: "Auto", icon: CHROME_ICONS.auto },
  { mode: "light", label: "Light", icon: CHROME_ICONS.sun },
  { mode: "dark", label: "Dark", icon: CHROME_ICONS.moon },
];

/** Classify a `PageApiStatus` into a concise badge and actions for the Page Menu. */
export function describeApiConnection(api: PageApiStatus): ApiConnectionPresentation {
  const displayName = api.name?.trim() || api.id;
  if (api.grantState === "needs_connect" || (api.auth === "oauth2" && api.connected === false)) {
    return { displayName, badgeText: "Sign in required", tone: "action", actionKind: "connect", actionLabel: "Connect" };
  }
  if (api.grantState === "needs_setup" || api.grantState === "needs_grant" || api.needsGrant) {
    if (api.personalSupported !== false) {
      return { displayName, badgeText: "Setup needed", tone: "setup", actionKind: "personal-token", actionLabel: "Use personal token" };
    }
    return {
      displayName,
      badgeText: "Setup needed",
      tone: "setup",
      actionKind: "setup",
      actionLabel: api.grantState === "needs_grant" ? "Request access" : "Setup",
    };
  }
  if (api.credentialSource === "personal") {
    return { displayName, badgeText: "Connected (Personal)", tone: "personal", actionKind: "disconnect", actionLabel: "Disconnect" };
  }
  if (api.credentialSource === "org_oauth") {
    return {
      displayName,
      badgeText: "Connected (Org OAuth)",
      tone: "org",
      actionKind: "disconnect",
      actionLabel: "Disconnect",
      ...(api.personalSupported !== false
        ? { secondaryAction: { kind: "personal-token" as const, label: "Personal token" as const } }
        : {}),
    };
  }
  if (api.credentialSource === "org_shared") {
    if (api.personalSupported === true) {
      return { displayName, badgeText: "Connected (Org)", tone: "org", actionKind: "personal-token", actionLabel: "Use personal token" };
    }
    return { displayName, badgeText: "Connected (Org)", tone: "org", actionKind: "none", actionLabel: null };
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
  link.href = "/console/settings/connections";
  link.target = "_blank";
  link.rel = "noopener";
  return link;
}

const toErrorText = (err: unknown, fallback: string) =>
  err instanceof Error && err.message ? err.message : fallback;

/**
 * Lazy-loaded API Connections section embedded inside the Page Menu popover.
 * Performs zero network fetches on mount; loads only when `onMenuOpen()` is called.
 */
export function createConnectionsSection(opts: ConnectionsSectionOptions): ConnectionsSectionHandle {
  const doFetch = opts.fetcher ?? globalThis.fetch.bind(globalThis);
  const section = el("section", "menu-section conn-section");
  const title = el("div", "menu-section-title", "API Connections");
  const body = el("div", "conn-body");
  appendNodes(section, title, body);

  let loading = false;
  let accessModalOpen = false;
  let errorText: string | null = null;
  let apis: PageApiStatus[] | null = null;
  let fetchedAt = 0;
  let requestSeq = 0;
  const busyById = new Map<string, "access" | "disconnect">();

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
    if (busyById.has(apiId)) return;
    busyById.set(apiId, "access");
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
      busyById.delete(apiId);
      accessModalOpen = false;
      if (succeeded) void load(true);
      else render();
    }
  }

  async function handleDisconnect(apiId: string): Promise<void> {
    if (busyById.has(apiId)) return;
    busyById.set(apiId, "disconnect");
    errorText = null;
    render();
    try {
      if (opts.onDisconnectApi) {
        await opts.onDisconnectApi(apiId);
      } else {
        const res = await doFetch(`${opts.apisUrl}/${encodeURIComponent(apiId)}/connection`, {
          method: "DELETE",
          headers: REQUEST_HEADERS,
        });
        if (!res.ok) throw new Error(await readErrorMessage(res, `Could not disconnect (HTTP ${res.status}).`));
      }
      fetchedAt = 0;
      busyById.delete(apiId);
      await load(true);
    } catch (err) {
      busyById.delete(apiId);
      errorText = toErrorText(err, "Could not disconnect this connection.");
      render();
    }
  }

  function render(): void {
    body.replaceChildren();
    if (errorText) appendNodes(body, el("div", "conn-error", errorText));
    if (loading && apis === null) {
      const row = el("div", "conn-loading");
      appendNodes(row, el("span", "conn-spinner"), el("span", undefined, "Loading connections…"));
      appendNodes(body, row);
      return;
    }
    if (apis === null) {
      const retry = el("button", "conn-action", "Retry");
      retry.type = "button";
      retry.addEventListener("click", () => void load(true));
      const empty = el("div", "conn-empty");
      appendNodes(empty, retry);
      appendNodes(body, empty);
      return;
    }
    if (apis.length === 0) {
      const empty = el("div", "conn-empty");
      appendNodes(
        empty,
        el("p", "conn-empty-text", "This app doesn't use any outside API connections."),
        createSettingsLink("Manage in Settings"),
      );
      appendNodes(body, empty);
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
      const busyKind = busyById.get(api.id);
      const busy = busyKind !== undefined;
      const buttons: HTMLButtonElement[] = [];
      if (info.secondaryAction) {
        const secondary = el(
          "button",
          "conn-action",
          busyKind === "access" ? "Opening…" : info.secondaryAction.label,
        );
        secondary.type = "button";
        secondary.disabled = busy;
        secondary.addEventListener("click", () => void handleOpenAccess(api.id));
        buttons.push(secondary);
      }
      if (info.actionKind !== "none" && info.actionLabel) {
        const cls =
          info.actionKind === "disconnect"
            ? "conn-action danger"
            : info.tone === "org"
              ? "conn-action"
              : "conn-action primary";
        const btn = el(
          "button",
          cls,
          busyKind === "disconnect"
            ? "Disconnecting…"
            : busyKind === "access" && !info.secondaryAction
              ? "Opening…"
              : info.actionLabel,
        );
        btn.type = "button";
        btn.disabled = busy;
        btn.addEventListener("click", () =>
          void (info.actionKind === "disconnect" ? handleDisconnect(api.id) : handleOpenAccess(api.id)),
        );
        buttons.push(btn);
      }
      if (buttons.length === 1) {
        appendNodes(item, buttons[0]!);
      } else if (buttons.length > 1) {
        const actions = el("div", "conn-actions");
        appendNodes(actions, ...buttons);
        appendNodes(item, actions);
      }
      appendNodes(list, item);
    }
    const footer = el("div", "conn-footer");
    appendNodes(footer, createSettingsLink("Manage in Settings"));
    appendNodes(body, list, footer);
  }

  return {
    element: section as HTMLDivElement,
    onMenuOpen() {
      if (apis === null || Date.now() - fetchedAt > CACHE_TTL_MS) void load(false);
      else render();
    },
    isAccessModalOpen: () => accessModalOpen,
  };
}

/**
 * Unified Page Menu (`⋯`) popover consolidating Appearance, lazy API Connections, and Owner Tools.
 */
export function createPageMenuPopover(opts: PageMenuPopoverOptions): PageMenuPopoverHandle {
  const triggerBtn = el("button", "menu-btn");
  triggerBtn.type = "button";
  triggerBtn.title = "Page menu";
  triggerBtn.setAttribute("aria-label", "Page menu");
  triggerBtn.setAttribute("aria-haspopup", "true");
  triggerBtn.setAttribute("aria-expanded", "false");
  appendNodes(triggerBtn, chromeIcon(CHROME_ICONS.ellipsis, 14));

  const popover = el("div", "popover menu-popover");
  popover.setAttribute("role", "dialog");
  popover.setAttribute("aria-label", "Page menu");
  popover.tabIndex = -1;

  // 1. Appearance section (3-way segmented control: Auto / Light / Dark)
  let currentAppearance: ThemeAppearance = opts.appearancePreference ?? "system";
  const appearanceBtns = new Map<ThemeAppearance, HTMLButtonElement>();
  const syncAppearance = (mode: ThemeAppearance) => {
    currentAppearance = mode;
    for (const [m, btn] of appearanceBtns) {
      const active = m === currentAppearance;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-pressed", active ? "true" : "false");
    }
  };

  if (opts.onSetAppearance || opts.onToggleAppearance) {
    const section = el("section", "menu-section");
    appendNodes(section, el("div", "menu-section-title", "Appearance"));
    const group = el("div", "appearance-seg");
    group.setAttribute("role", "group");
    group.setAttribute("aria-label", "Appearance");
    for (const item of APPEARANCE_OPTIONS) {
      const btn = el("button", "appearance-opt");
      btn.type = "button";
      btn.setAttribute("data-appearance", item.mode);
      appendNodes(btn, chromeIcon(item.icon, 13), el("span", undefined, item.label));
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        if (opts.onSetAppearance) {
          syncAppearance(item.mode);
          opts.onSetAppearance(item.mode);
        } else {
          opts.onToggleAppearance?.();
        }
      });
      appearanceBtns.set(item.mode, btn);
      appendNodes(group, btn);
    }
    syncAppearance(currentAppearance);
    appendNodes(section, group);
    appendNodes(popover, section);
  }

  // 2. API Connections section (lazy fetch on open — NEVER gated on viewAsMember)
  const connectionsSection =
    opts.apisUrl && opts.onOpenApiAccess
      ? createConnectionsSection({
          apisUrl: opts.apisUrl,
          onOpenApiAccess: opts.onOpenApiAccess,
          ...(opts.onDisconnectApi ? { onDisconnectApi: opts.onDisconnectApi } : {}),
          ...(opts.fetcher ? { fetcher: opts.fetcher } : {}),
        })
      : null;
  if (connectionsSection) {
    appendNodes(popover, connectionsSection.element);
  }

  // 3. Owner Tools section (database owners only)
  if (opts.onToggleViewAsMember) {
    const ownerSection = el("section", "menu-section owner-section");
    appendNodes(ownerSection, el("div", "menu-section-title", "Owner Tools"));

    const viewAsMember = Boolean(opts.viewAsMember);
    const toggleRow = el("button", viewAsMember ? "menu-toggle-row active" : "menu-toggle-row");
    toggleRow.type = "button";
    toggleRow.setAttribute("role", "switch");
    toggleRow.setAttribute("aria-checked", viewAsMember ? "true" : "false");
    const copyCol = el("span", "menu-toggle-copy");
    appendNodes(
      copyCol,
      el("span", "menu-toggle-label", "Preview as member"),
      el("span", "menu-toggle-desc", "Enforce Security Rules as a regular member"),
    );
    const switchTrack = el("span", viewAsMember ? "menu-switch on" : "menu-switch");
    switchTrack.setAttribute("aria-hidden", "true");
    appendNodes(switchTrack, el("span", "menu-switch-thumb"));
    appendNodes(toggleRow, copyCol, switchTrack);
    toggleRow.addEventListener("click", (ev) => {
      ev.stopPropagation();
      opts.onToggleViewAsMember!();
    });

    const inspectLink = el("a", "menu-link-row");
    inspectLink.href = `/console/databases/${encodeURIComponent(opts.databaseId)}`;
    appendNodes(
      inspectLink,
      el("span", "menu-link-label", "Inspect database"),
      chromeIcon(CHROME_ICONS.arrowRight, 13),
    );

    appendNodes(ownerSection, toggleRow, inspectLink);
    appendNodes(popover, ownerSection);
  }

  let open = false;
  const setOpen = (next: boolean) => {
    if (next === open) return;
    if (next) opts.onWillOpen?.();
    open = next;
    popover.classList.toggle("open", open);
    triggerBtn.classList.toggle("active", open);
    triggerBtn.setAttribute("aria-expanded", open ? "true" : "false");
    opts.onOpenChange?.(open);
    if (open) {
      connectionsSection?.onMenuOpen();
      popover.focus({ preventScroll: true });
    }
  };

  triggerBtn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    setOpen(!open);
  });
  popover.addEventListener("click", (ev) => ev.stopPropagation());
  document.addEventListener("click", () => {
    if (open && !connectionsSection?.isAccessModalOpen()) setOpen(false);
  });
  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && open && !connectionsSection?.isAccessModalOpen()) {
      ev.preventDefault();
      setOpen(false);
      triggerBtn.focus();
    }
  });

  return {
    triggerBtn,
    popover,
    isOpen: () => open,
    close: () => setOpen(false),
    setAppearance: syncAppearance,
  };
}
