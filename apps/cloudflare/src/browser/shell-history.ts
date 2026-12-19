import { SITE_HISTORY_INIT_MESSAGE, SITE_POPSTATE_MESSAGE } from "@flamingo/protocol";

export const RESERVED_SHELL_HASH_RE = /^#(?:fl-comment|fl-view|flamingo-view)=/i;
const MAX_STATE_BYTES = 128 * 1024;

export interface ShellRoute { path: string; search: string; hash: string }
export interface ShellTargetUrl extends ShellRoute { url: URL }
export interface ShellHistoryState extends ShellRoute {
  __flNav: true;
  docId: number;
  pageState: unknown;
}
export interface ShellHistoryDeps {
  siteBase: string;
  sandboxBase: string;
  databaseName: string;
  getFrame: () => HTMLIFrameElement;
  replaceFrame: (sandboxUrl: string) => void;
  onRouteChanged: (path: string) => void;
}
export interface ShellHistoryHandle {
  handleFrameReady(): void;
  handleLocationMessage(msg: { mode?: unknown; path?: unknown; search?: unknown; hash?: unknown; state?: unknown; title?: unknown }): void;
  handleNavigateMessage(msg: { path?: unknown; search?: unknown; hash?: unknown; replace?: unknown; state?: unknown }): void;
  handleHistoryGoMessage(delta: unknown): void;
}

export const isReservedShellHash = (hash: string): boolean => RESERVED_SHELL_HASH_RE.test(hash);
export const stripReservedShellHash = (hash: string): string => (isReservedShellHash(hash) ? "" : hash);

export function siteRouteFromLocation(
  siteBase: string,
  loc: Pick<Location, "pathname" | "search" | "hash">,
): ShellRoute {
  const pathname = loc.pathname || "/";
  const path =
    pathname === siteBase
      ? "/"
      : pathname.startsWith(`${siteBase}/`)
        ? pathname.slice(siteBase.length) || "/"
        : "/";
  return { path, search: loc.search || "", hash: stripReservedShellHash(loc.hash || "") };
}

/**
 * Strictly resolve a page-originated `(path, search, hash)` within `siteBase` on `origin`.
 * Returns `null` if the target would escape `siteBase` or `origin`.
 */
export function resolveShellTargetUrl(
  siteBase: string,
  origin: string,
  path: unknown,
  search: unknown,
  hash: unknown,
): ShellTargetUrl | null {
  let rawPath: string;
  if (path === undefined || path === null || path === "") {
    rawPath = "/";
  } else if (
    typeof path !== "string" ||
    !path.startsWith("/") ||
    path.startsWith("//") ||
    path.includes("?") ||
    path.includes("#") ||
    path.includes("\\")
  ) {
    return null;
  } else {
    rawPath = path;
  }

  let candidate: URL;
  try {
    candidate = new URL(`${siteBase}${rawPath}`, origin);
  } catch {
    return null;
  }
  if (candidate.origin !== origin) return null;
  if (candidate.pathname !== siteBase && !candidate.pathname.startsWith(`${siteBase}/`)) return null;

  candidate.search = typeof search === "string" && search.startsWith("?") ? search : "";
  candidate.hash = typeof hash === "string" && hash.startsWith("#") ? stripReservedShellHash(hash) : "";
  return {
    url: candidate,
    path: candidate.pathname.slice(siteBase.length) || "/",
    search: candidate.search,
    hash: candidate.hash,
  };
}

function isShellHistoryState(value: unknown): value is ShellHistoryState {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return v.__flNav === true && typeof v.docId === "number" && typeof v.path === "string";
}

function sanitizePageState(value: unknown): unknown {
  if (value === undefined || value === null) return null;
  try {
    const json = JSON.stringify(value);
    if (typeof json === "string" && new TextEncoder().encode(json).byteLength > MAX_STATE_BYTES) return null;
  } catch {}
  return value;
}

/**
 * Shell-owned real browser history controller for hosted sites (`flamingo:pages`).
 * Same-document SPA transitions push/replace entries tagged with `currentDocId` and dispatch
 * `flamingo:popstate` to the iframe with zero reload; cross-document transitions bump `currentDocId`
 * and swap the `<iframe>` element via `replaceFrame` so iframe joint history stays clean.
 */
export function createShellHistory(deps: ShellHistoryDeps): ShellHistoryHandle {
  let currentDocId = Date.now() * 1000 + Math.floor(Math.random() * 1000);
  let currentRoute = siteRouteFromLocation(deps.siteBase, location);
  const existing = isShellHistoryState(history.state) ? history.state : null;
  let currentPageState: unknown =
    existing &&
    existing.path === currentRoute.path &&
    existing.search === currentRoute.search &&
    existing.hash === currentRoute.hash
      ? sanitizePageState(existing.pageState)
      : null;
  let lastRawHash = location.hash;

  const makeEntry = (route: ShellRoute, pageState: unknown): ShellHistoryState => ({
    __flNav: true,
    docId: currentDocId,
    ...route,
    pageState,
  });

  history.replaceState(makeEntry(currentRoute, currentPageState), "", location.href);
  window.addEventListener("hashchange", () => {
    lastRawHash = location.hash;
  });

  window.addEventListener("popstate", (event) => {
    const rawHash = location.hash;
    const wasReserved = isReservedShellHash(lastRawHash);
    const isReserved = isReservedShellHash(rawHash);
    lastRawHash = rawHash;

    const next = siteRouteFromLocation(deps.siteBase, location);
    if (
      (isReserved || wasReserved) &&
      next.path === currentRoute.path &&
      next.search === currentRoute.search &&
      next.hash === currentRoute.hash
    ) {
      return;
    }

    const state = isShellHistoryState(event.state) ? event.state : null;
    if (state && state.docId === currentDocId) {
      currentRoute = next;
      currentPageState = sanitizePageState(state.pageState);
      deps.getFrame().contentWindow?.postMessage(
        { type: SITE_POPSTATE_MESSAGE, sandboxBase: deps.sandboxBase, ...next, state: currentPageState },
        "*",
      );
      deps.onRouteChanged(next.path);
      return;
    }

    currentDocId += 1;
    currentRoute = next;
    currentPageState = sanitizePageState(state?.pageState ?? null);
    history.replaceState(makeEntry(next, currentPageState), "", location.href);
    deps.onRouteChanged(next.path);
    deps.replaceFrame(`${deps.sandboxBase}${next.path}${next.search}${next.hash}`);
  });

  return {
    handleFrameReady(): void {
      deps.getFrame().contentWindow?.postMessage(
        { type: SITE_HISTORY_INIT_MESSAGE, sandboxBase: deps.sandboxBase, state: currentPageState },
        "*",
      );
    },

    handleLocationMessage(msg): void {
      const target = resolveShellTargetUrl(deps.siteBase, location.origin, msg.path, msg.search, msg.hash);
      if (!target) return;
      document.title = typeof msg.title === "string" && msg.title ? msg.title.slice(0, 200) : deps.databaseName;
      const mode = msg.mode === "push" ? "push" : "replace";
      const nextPageState = msg.state !== undefined ? sanitizePageState(msg.state) : mode === "push" ? null : currentPageState;
      const nextRoute: ShellRoute = { path: target.path, search: target.search, hash: target.hash };
      const routeChanged =
        nextRoute.path !== currentRoute.path || nextRoute.search !== currentRoute.search || nextRoute.hash !== currentRoute.hash;

      const entry = makeEntry(nextRoute, nextPageState);
      if (mode === "push") {
        history.pushState(entry, "", target.url);
      } else {
        const keepHash =
          isReservedShellHash(location.hash) &&
          nextRoute.path === currentRoute.path &&
          nextRoute.search === currentRoute.search &&
          nextRoute.hash === "";
        history.replaceState(entry, "", keepHash ? location.href : target.url);
      }
      currentRoute = nextRoute;
      currentPageState = nextPageState;
      lastRawHash = location.hash;
      if (routeChanged) deps.onRouteChanged(target.path);
    },

    handleNavigateMessage(msg): void {
      const target = resolveShellTargetUrl(deps.siteBase, location.origin, msg.path, msg.search ?? "", msg.hash ?? "");
      if (!target) return;
      currentDocId += 1;
      const nextRoute: ShellRoute = { path: target.path, search: target.search, hash: target.hash };
      currentRoute = nextRoute;
      currentPageState = sanitizePageState(msg.state ?? null);
      const entry = makeEntry(nextRoute, currentPageState);
      if (msg.replace === true || target.url.href === location.href) history.replaceState(entry, "", target.url);
      else history.pushState(entry, "", target.url);
      lastRawHash = location.hash;
      deps.onRouteChanged(target.path);
      deps.replaceFrame(`${deps.sandboxBase}${target.path}${target.search}${target.hash}`);
    },

    handleHistoryGoMessage(delta): void {
      if (typeof delta !== "number" || !Number.isFinite(delta)) return;
      const n = Math.trunc(delta);
      if (n !== 0) history.go(Math.max(-50, Math.min(50, n)));
    },
  };
}
