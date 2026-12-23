import {
  isReservedShellHash,
  RESERVED_SHELL_HASH_RE,
  sanitizeSiteState,
  SITE_HISTORY_INIT_MESSAGE,
  SITE_POPSTATE_MESSAGE,
  stripReservedShellHash,
} from "@flamingo/protocol";

export { isReservedShellHash, RESERVED_SHELL_HASH_RE, sanitizeSiteState, stripReservedShellHash };

export interface ShellRoute {
  path: string;
  search: string;
  hash: string;
}

export interface ShellTargetUrl extends ShellRoute {
  url: URL;
}

export interface ShellHistoryState extends ShellRoute {
  __flNav: true;
  docId: number;
  index: number;
  siteBase?: string;
  pageState: unknown;
}

export interface ShellHistoryDeps {
  siteBase: string;
  sandboxBase: string;
  databaseName: string;
  getFrame: () => HTMLIFrameElement;
  replaceFrame: (sandboxUrl: string, initialPageState: unknown) => void;
  onRouteChanged: (path: string) => void;
}

export interface ShellHistoryHandle {
  getPageState(): unknown;
  handleFrameReady(): void;
  handleLocationMessage(msg: {
    mode?: unknown;
    path?: unknown;
    search?: unknown;
    hash?: unknown;
    state?: unknown;
    title?: unknown;
  }): void;
  handleNavigateMessage(msg: {
    path?: unknown;
    search?: unknown;
    hash?: unknown;
    replace?: unknown;
    state?: unknown;
  }): void;
  handleHistoryGoMessage(delta: unknown): void;
}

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
  // Assign hash first so WHATWG URL normalization strips ASCII tabs/newlines before checking reserved shell prefixes.
  candidate.hash = typeof hash === "string" && hash.startsWith("#") ? hash : "";
  if (isReservedShellHash(candidate.hash)) candidate.hash = "";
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

/**
 * Shell-owned real browser history controller for hosted sites (`flamingo:pages`).
 * Same-document SPA transitions push/replace entries tagged with `currentDocId` and dispatch
 * `flamingo:popstate` to the iframe with zero reload; cross-document transitions assign/adopt
 * document IDs and swap the `<iframe>` element via `replaceFrame` so iframe joint history stays clean.
 */
export function createShellHistory(deps: ShellHistoryDeps): ShellHistoryHandle {
  let nextDocId = Date.now() * 1000 + Math.floor(Math.random() * 1000);
  let currentRoute = siteRouteFromLocation(deps.siteBase, location);
  const existing = isShellHistoryState(history.state) ? history.state : null;
  const existingMatches = Boolean(
    existing &&
      (!existing.siteBase || existing.siteBase === deps.siteBase) &&
      existing.path === currentRoute.path &&
      existing.search === currentRoute.search &&
      existing.hash === currentRoute.hash,
  );
  let currentDocId = existingMatches ? existing!.docId : nextDocId;
  nextDocId = Math.max(nextDocId, currentDocId);
  let currentIndex =
    existingMatches && typeof existing!.index === "number" && Number.isFinite(existing!.index) && existing!.index >= 0
      ? existing!.index
      : 0;
  let minIndex = 0;
  let maxIndex = currentIndex;
  let currentPageState: unknown = existingMatches ? sanitizeSiteState(existing!.pageState) : null;
  let lastRawHash = location.hash;

  const makeEntry = (docId: number, index: number, route: ShellRoute, pageState: unknown): ShellHistoryState => ({
    __flNav: true,
    docId,
    index,
    siteBase: deps.siteBase,
    ...route,
    pageState,
  });

  try {
    history.replaceState(makeEntry(currentDocId, currentIndex, currentRoute, currentPageState), "", location.href);
  } catch {
    // Ignore history restrictions on startup.
  }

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
      currentPageState = sanitizeSiteState(state.pageState);
      if (typeof state.index === "number" && Number.isFinite(state.index)) {
        currentIndex = state.index;
        minIndex = Math.min(minIndex, currentIndex);
        maxIndex = Math.max(maxIndex, currentIndex);
      }
      deps.getFrame().contentWindow?.postMessage(
        { type: SITE_POPSTATE_MESSAGE, sandboxBase: deps.sandboxBase, ...next, state: currentPageState },
        "*",
      );
      deps.onRouteChanged(next.path);
      return;
    }

    // Hash-only navigation with null state (e.g., viewer edited `#section` in the address bar):
    // handle in-page without reloading the iframe.
    if (!state && next.path === currentRoute.path && next.search === currentRoute.search) {
      const nextIndex = currentIndex + 1;
      try {
        history.replaceState(makeEntry(currentDocId, nextIndex, next, null), "", location.href);
      } catch {
        // Continue delivering in-page hash popstate.
      }
      currentRoute = next;
      currentPageState = null;
      currentIndex = nextIndex;
      maxIndex = Math.max(maxIndex, currentIndex);
      deps.getFrame().contentWindow?.postMessage(
        { type: SITE_POPSTATE_MESSAGE, sandboxBase: deps.sandboxBase, ...next, state: null },
        "*",
      );
      deps.onRouteChanged(next.path);
      return;
    }

    // True cross-document traversal: preserve historical docId when present so subsequent
    // same-document Back/Forward steps within that document stay reload-free.
    const adoptedDocId = state && typeof state.docId === "number" ? state.docId : ++nextDocId;
    nextDocId = Math.max(nextDocId, adoptedDocId);
    const nextIndex =
      state && typeof state.index === "number" && Number.isFinite(state.index) ? state.index : currentIndex;
    const nextPageState = sanitizeSiteState(state?.pageState ?? null);
    try {
      history.replaceState(makeEntry(adoptedDocId, nextIndex, next, nextPageState), "", location.href);
    } catch {
      // Continue swapping frame to keep rendered document in sync with location.
    }
    currentDocId = adoptedDocId;
    currentRoute = next;
    currentPageState = nextPageState;
    currentIndex = nextIndex;
    minIndex = Math.min(minIndex, currentIndex);
    maxIndex = Math.max(maxIndex, currentIndex);
    deps.replaceFrame(`${deps.sandboxBase}${next.path}${next.search}${next.hash}`, currentPageState);
    deps.onRouteChanged(next.path);
  });

  return {
    getPageState(): unknown {
      return currentPageState;
    },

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
      const nextPageState = msg.state !== undefined ? sanitizeSiteState(msg.state) : mode === "push" ? null : currentPageState;
      const nextRoute: ShellRoute = { path: target.path, search: target.search, hash: target.hash };
      const routeChanged =
        nextRoute.path !== currentRoute.path || nextRoute.search !== currentRoute.search || nextRoute.hash !== currentRoute.hash;
      const nextIndex = mode === "push" ? currentIndex + 1 : currentIndex;
      const entry = makeEntry(currentDocId, nextIndex, nextRoute, nextPageState);

      try {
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
      } catch {
        return;
      }

      currentRoute = nextRoute;
      currentPageState = nextPageState;
      currentIndex = nextIndex;
      if (mode === "push") maxIndex = nextIndex;
      else maxIndex = Math.max(maxIndex, nextIndex);
      lastRawHash = location.hash;
      if (routeChanged) deps.onRouteChanged(target.path);
    },

    handleNavigateMessage(msg): void {
      const target = resolveShellTargetUrl(deps.siteBase, location.origin, msg.path, msg.search ?? "", msg.hash ?? "");
      if (!target) return;
      const nextDoc = nextDocId + 1;
      const isReplace = msg.replace === true || target.url.href === location.href;
      const nextIndex = isReplace ? currentIndex : currentIndex + 1;
      const nextRoute: ShellRoute = { path: target.path, search: target.search, hash: target.hash };
      const nextPageState = sanitizeSiteState(msg.state ?? null);
      const entry = makeEntry(nextDoc, nextIndex, nextRoute, nextPageState);

      try {
        if (isReplace) history.replaceState(entry, "", target.url);
        else history.pushState(entry, "", target.url);
      } catch {
        return;
      }

      nextDocId = nextDoc;
      currentDocId = nextDoc;
      currentRoute = nextRoute;
      currentPageState = nextPageState;
      currentIndex = nextIndex;
      if (!isReplace) maxIndex = nextIndex;
      else maxIndex = Math.max(maxIndex, nextIndex);
      lastRawHash = location.hash;
      deps.replaceFrame(`${deps.sandboxBase}${target.path}${target.search}${target.hash}`, currentPageState);
      deps.onRouteChanged(target.path);
    },

    handleHistoryGoMessage(delta): void {
      if (typeof delta !== "number" || !Number.isFinite(delta)) return;
      const n = Math.trunc(delta);
      if (n === 0) return;
      const clampedTarget = Math.max(minIndex, Math.min(maxIndex, currentIndex + n));
      const clampedDelta = clampedTarget - currentIndex;
      if (clampedDelta !== 0) history.go(Math.max(-50, Math.min(50, clampedDelta)));
    },
  };
}
