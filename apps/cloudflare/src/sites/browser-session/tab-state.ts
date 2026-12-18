import {
  FlamingoError,
  type AuthContext,
  type BrowserConsoleEntry,
  type BrowserConsoleLevel,
  type BrowserNavigateInput,
  type BrowserNetworkEntry,
  type BrowserRoleInfo,
  type BrowserTabSummary,
} from "@flamingo/protocol";
import { MAX_PREVIEW_DRAFT_HTML_BYTES, MAX_PREVIEW_TAB_ROW_BYTES } from "../../dos/member-do.ts";
import type {
  PreviewBrowserHistoryEntry,
  PreviewBrowserSessionState,
  PreviewBrowserTabState,
} from "../browser-session-types.ts";
import { normalizePreviewRoute, sanitizeDiagnosticUrl } from "../preview.ts";
import {
  MAX_MESSAGE_CHARS,
  MAX_STORED_CONSOLE,
  MAX_STORED_NETWORK,
  MAX_STORED_PAGE_ERRORS,
  MAX_TAB_HISTORY,
} from "./connector.ts";

const SITE_URL_RE = /^\/sites\/([^/]+)\/([^/]+)(?:\/(.*))?$/;
const utf8Encoder = new TextEncoder();

export const CONSOLE_LEVEL_RANK: Record<BrowserConsoleLevel, number> = {
  error: 0,
  warning: 1,
  info: 2,
  debug: 3,
};

export function truncate(text: string): string {
  return text.length > MAX_MESSAGE_CHARS ? `${text.slice(0, MAX_MESSAGE_CHARS)}…` : text;
}

export function consoleTypeToLevel(type: string): BrowserConsoleLevel {
  const t = type.toLowerCase();
  if (t === "error" || t === "assert" || t === "pageerror") return "error";
  if (t === "warning" || t === "warn") return "warning";
  if (t === "debug" || t === "trace" || t === "verbose") return "debug";
  return "info";
}

export function defaultRoleInfo(auth: AuthContext): BrowserRoleInfo {
  return {
    simulated: false,
    uid: auth.uid,
    displayName:
      (typeof auth.claims?.name === "string" && auth.claims.name.trim()) ||
      (typeof auth.claims?.preferred_username === "string" && auth.claims.preferred_username.trim()) ||
      auth.agent?.name ||
      null,
    principalType: auth.principalType,
    roles: [...new Set([...(auth.member?.roles ?? []), ...(auth.dbRoles ?? [])])],
    isOwner: false,
  };
}

export function buildTabSummaries(state: PreviewBrowserSessionState): BrowserTabSummary[] {
  return state.tabs.map((tab, index) => ({
    index,
    active: index === state.activeTabIndex,
    title: tab.title,
    url: tab.url,
    ...(tab.databaseId ? { databaseId: tab.databaseId } : {}),
    ...(tab.route ? { route: tab.route } : {}),
    mode: tab.mode,
    ...(tab.roleInfo ? { role: tab.roleInfo } : {}),
  }));
}

export function consoleSummaryOf(tab: PreviewBrowserTabState): { total: number; errors: number; warnings: number } {
  let errors = 0;
  let warnings = 0;
  for (const m of tab.consoleMessages) {
    if (m.level === "error") errors += 1;
    else if (m.level === "warning") warnings += 1;
  }
  return { total: tab.consoleMessages.length, errors, warnings };
}

export function appendConsole(tab: PreviewBrowserTabState, entry: BrowserConsoleEntry): void {
  const prev = tab.consoleMessages[tab.consoleMessages.length - 1];
  if (prev && prev.type === entry.type && prev.text === entry.text && Math.abs(entry.timestamp - prev.timestamp) < 250) {
    return;
  }
  tab.consoleMessages.push({
    ...entry,
    text: truncate(sanitizeDiagnosticUrl(entry.text)),
  });
  if (tab.consoleMessages.length > MAX_STORED_CONSOLE) {
    tab.consoleMessages.splice(0, tab.consoleMessages.length - MAX_STORED_CONSOLE);
  }
}

export function appendPageError(tab: PreviewBrowserTabState, message: string): void {
  const clean = truncate(sanitizeDiagnosticUrl(message));
  const prev = tab.pageErrors[tab.pageErrors.length - 1];
  if (prev === clean) return;
  tab.pageErrors.push(clean);
  if (tab.pageErrors.length > MAX_STORED_PAGE_ERRORS) {
    tab.pageErrors.splice(0, tab.pageErrors.length - MAX_STORED_PAGE_ERRORS);
  }
}

export function appendNetwork(tab: PreviewBrowserTabState, entry: BrowserNetworkEntry): void {
  tab.networkRequests.push({
    ...entry,
    url: sanitizeDiagnosticUrl(entry.url),
    ...(entry.failure ? { failure: truncate(entry.failure) } : {}),
  });
  if (tab.networkRequests.length > MAX_STORED_NETWORK) {
    tab.networkRequests.splice(0, tab.networkRequests.length - MAX_STORED_NETWORK);
  }
}

export function validateDraftHtmlSize(html: string | undefined): void {
  if (html === undefined) return;
  const bytes = utf8Encoder.encode(html).byteLength;
  if (bytes > MAX_PREVIEW_DRAFT_HTML_BYTES) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Inline HTML (${bytes} bytes) exceeds the ${MAX_PREVIEW_DRAFT_HTML_BYTES}-byte preview limit.`,
      { hint: "Reduce inline HTML size or save large assets to flamingo:pages." },
    );
  }
}

export function recordTabHistory(tab: PreviewBrowserTabState, entry: PreviewBrowserHistoryEntry): void {
  const list = tab.history ? [...tab.history] : [];
  const curIdx = typeof tab.historyIndex === "number" ? tab.historyIndex : list.length - 1;
  const truncated = curIdx >= 0 ? list.slice(0, curIdx + 1) : [];
  truncated.push(entry);
  while (truncated.length > MAX_TAB_HISTORY) {
    truncated.shift();
  }
  tab.history = truncated;
  tab.historyIndex = truncated.length - 1;

  // Keep total encoded tab row safely below MemberDO's MAX_PREVIEW_TAB_ROW_BYTES ceiling
  // by stripping draftHtml from oldest non-current history entries first, then trimming oldest history.
  const tabRowBytes = () => utf8Encoder.encode(JSON.stringify(tab)).byteLength;
  for (let i = 0; i < truncated.length - 1 && tabRowBytes() > MAX_PREVIEW_TAB_ROW_BYTES; i += 1) {
    if (truncated[i]!.draftHtml !== undefined) {
      const { draftHtml: _drop, ...rest } = truncated[i]!;
      truncated[i] = rest;
    }
  }
  while (truncated.length > 1 && tabRowBytes() > MAX_PREVIEW_TAB_ROW_BYTES) {
    truncated.shift();
    tab.historyIndex = truncated.length - 1;
  }
  // If current entry duplicates tab.draftHtml and still exceeds the row cap, avoid storing it twice.
  if (truncated.length > 0 && truncated[truncated.length - 1]!.draftHtml !== undefined && tabRowBytes() > MAX_PREVIEW_TAB_ROW_BYTES) {
    const { draftHtml: _drop, ...rest } = truncated[truncated.length - 1]!;
    truncated[truncated.length - 1] = rest;
  }
}

export function parseNavigateTarget(
  origin: string,
  auth: AuthContext,
  input: Pick<BrowserNavigateInput, "databaseId" | "route" | "html" | "url">,
  currentTab?: PreviewBrowserTabState,
): { databaseId?: string; route?: string; html?: string } {
  if (input.databaseId || input.html !== undefined) {
    let route = input.route;
    if (input.url) {
      const parsed = parseSiteUrlOrRelative(origin, auth, input.url, input.databaseId);
      if (input.databaseId && parsed.explicitDatabaseId && parsed.databaseId !== input.databaseId) {
        throw new FlamingoError(
          "INVALID_QUERY",
          `Conflicting databaseId '${input.databaseId}' and site URL database '${parsed.databaseId}'.`,
          { hint: "Pass matching databaseId and url, or omit databaseId when passing a full /sites/<org>/<db>/... URL." },
        );
      }
      if (route === undefined) {
        route = parsed.route;
      }
    }
    return {
      ...(input.databaseId ? { databaseId: input.databaseId } : {}),
      ...(route !== undefined ? { route } : {}),
      ...(input.html !== undefined ? { html: input.html } : {}),
    };
  }

  if (input.url) {
    const parsed = parseSiteUrlOrRelative(origin, auth, input.url, currentTab?.databaseId);
    return { databaseId: parsed.databaseId, route: parsed.route };
  }

  if (input.route !== undefined) {
    if (!currentTab?.databaseId) {
      throw new FlamingoError(
        "INVALID_QUERY",
        "'route' requires 'databaseId' (or an active database tab in this browser session).",
        { hint: "Pass databaseId alongside route, or pass html for a standalone page." },
      );
    }
    return { databaseId: currentTab.databaseId, route: input.route };
  }

  throw new FlamingoError(
    "INVALID_QUERY",
    "Provide 'databaseId' (and optional 'route'), 'html', or a Flamingo site 'url' to navigate.",
    {
      hint: "Examples: { databaseId: 'db_...', route: '/' }, { databaseId: 'db_...', html: '...' }, { html: '...' }, or { url: '/tasks' } inside an open database session.",
    },
  );
}

export function parseSiteUrlOrRelative(
  origin: string,
  auth: AuthContext,
  rawUrl: string,
  fallbackDatabaseId?: string,
): { databaseId: string; route: string; explicitDatabaseId: boolean } {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new FlamingoError("INVALID_QUERY", "Navigation URL cannot be empty.");
  }

  const originUrl = new URL(origin);
  let pathname: string;
  let search = "";
  let hash = "";

  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new FlamingoError("INVALID_QUERY", `Invalid URL '${rawUrl}'.`);
    }
    if (parsed.origin !== originUrl.origin) {
      throw new FlamingoError(
        "INVALID_QUERY",
        `Preview browser is sandboxed to Flamingo sites on '${originUrl.origin}' and cannot navigate to '${parsed.origin}'.`,
        { hint: "Pass { databaseId, route } for a hosted page, { html } for inline HTML, or a same-origin /sites/<orgId>/<databaseId>/... URL." },
      );
    }
    pathname = parsed.pathname;
    search = parsed.search;
    hash = parsed.hash;
  } else if (trimmed.startsWith("//") || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Unsupported URL '${rawUrl}'. Preview browser only supports Flamingo site URLs and database-relative routes.`,
      { hint: "Pass { databaseId, route: '/' } or a database-relative route like '/tasks'." },
    );
  } else {
    const parsed = new URL(trimmed.startsWith("/") ? trimmed : `/${trimmed}`, originUrl);
    pathname = parsed.pathname;
    search = parsed.search;
    hash = parsed.hash;
  }

  const siteMatch = SITE_URL_RE.exec(pathname);
  if (siteMatch) {
    const urlOrgId = decodeURIComponent(siteMatch[1]!);
    const urlDbId = decodeURIComponent(siteMatch[2]!);
    if (urlOrgId !== auth.orgId) {
      throw new FlamingoError(
        "ORG_MISMATCH",
        `Site URL belongs to organization '${urlOrgId}', not active organization '${auth.orgId}'.`,
      );
    }
    const route = `/${siteMatch[3] ?? ""}${search}${hash}`;
    return { databaseId: urlDbId, route, explicitDatabaseId: true };
  }

  if (!fallbackDatabaseId) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Relative route '${rawUrl}' requires 'databaseId' (or an active database tab).`,
      { hint: "Pass databaseId alongside route/url, or pass a full /sites/<orgId>/<databaseId>/... path." },
    );
  }
  const normalized = normalizePreviewRoute(`${pathname}${search}${hash}`);
  return { databaseId: fallbackDatabaseId, route: normalized.display, explicitDatabaseId: false };
}
