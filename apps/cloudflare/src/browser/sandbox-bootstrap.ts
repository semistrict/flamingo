import {
  classifySiteLink,
  decodeInitFrameName,
  extractInitialSitePath,
  resolveSiteHistoryUrl,
  sanitizeSiteState,
  SITE_APPEARANCE_MESSAGE,
  SITE_HISTORY_GO_MESSAGE,
  SITE_HISTORY_INIT_MESSAGE,
  SITE_LOAD_BRIDGE_MESSAGE,
  SITE_LOCATION_MESSAGE,
  SITE_LOG_MESSAGE,
  SITE_NAVIGATE_MESSAGE,
  SITE_OPEN_LINK_MESSAGE,
  SITE_POPSTATE_MESSAGE,
  SITE_READY_MESSAGE,
  SITE_SCROLL_MESSAGE,
  SITE_UNLOAD_MESSAGE,
  stripReservedShellHash,
  stripSandboxUrls,
  stripSiteBasePrefix,
  type ResolvedSiteRoute,
  type SiteLocation,
  type EmbedHostInfo,
  type SiteNavigateOptions,
  type SiteRouteContext,
} from "@flamingo/protocol";
import { createScrollCollapseController } from "./chrome/scroll-collapse.ts";
import { installPageHost } from "./page-host.ts";

export interface SandboxBootstrapConfig {
  siteBase: string;
  sandboxBase: string;
  pageBridgeUrl: string;
  pageBridge: boolean;
  maxLogMessageLength: number;
}

interface NavigateEventLike extends Event {
  canIntercept?: boolean;
  hashChange?: boolean;
  downloadRequest?: string | null;
  formData?: FormData | null;
  navigationType?: string;
  destination?: { url?: string };
}

type ConsoleLogMethod = "debug" | "log" | "info" | "warn" | "error";

const CONSOLE_LEVEL_MAP: ReadonlyArray<readonly [ConsoleLogMethod, "debug" | "info" | "warn" | "error"]> = [
  ["debug", "debug"],
  ["log", "info"],
  ["info", "info"],
  ["warn", "warn"],
  ["error", "error"],
];

function describeValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Error) return value.stack || String(value);
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/**
 * Runs synchronously in `<head>` of every sandboxed hosted page before any
 * page scripts execute. Owns History API / `site.navigate` shimming, URL confinement,
 * synchronous `history.state` restoration, link interception, and console/error log forwarding.
 */
export function initSandboxBootstrap(config: SandboxBootstrapConfig): void {
  const { siteBase, sandboxBase, pageBridgeUrl, maxLogMessageLength } = config;
  let currentPath = extractInitialSitePath(location.pathname, sandboxBase);
  let currentSearch = location.search || "";
  let currentHash = stripReservedShellHash(location.hash || "");

  if (window.top === window) {
    location.replace(`${siteBase}${currentPath}${currentSearch}${location.hash}`);
    return;
  }

  let currentState: unknown = null;
  let stateInitializedFromName = false;
  let host: EmbedHostInfo | undefined;
  try {
    const decoded = decodeInitFrameName(window.name);
    host = decoded.host;
    if (decoded.found) {
      currentState = decoded.state;
      stateInitializedFromName = true;
    }
    if (decoded.found || host) window.name = "";
  } catch {
    // Ignore restricted window.name access.
  }

  let stateMutated = false;
  let suppressHashchange = false;
  let syncingFrameUrl = false;
  let bridgeLoaded = Boolean(config.pageBridge);

  const shellOrigin = new URL(location.href).origin;
  const origReplace = history.replaceState;

  const send = (msg: object): void => {
    parent.postMessage({ ...msg, sandboxBase }, shellOrigin);
  };

  const pageHost = installPageHost({ host, send });

  // Safari-style scroll-to-collapse / scroll-up-to-reveal controller (rAF-throttled, state-change-only messages).
  const scrollCollapse = createScrollCollapseController();
  const nowMs = (): number => (typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now());
  let lastReportedCollapsed = false;
  /** 0 until the frame has a size: this script may run before, and the browser then tells of no `resize`. */
  let lastViewportHeight = window.innerHeight || 0;
  let ignoreResizeUntil = 0;
  let scrollRaf: number | null = null;
  let pendingScrollTarget: EventTarget | null = null;

  const reportCollapsed = (next: boolean): void => {
    if (next === lastReportedCollapsed) return;
    lastReportedCollapsed = next;
    ignoreResizeUntil = nowMs() + 280;
    send({ type: SITE_SCROLL_MESSAGE, collapsed: next });
  };

  const resetScrollCollapse = (): void => {
    scrollCollapse.reset();
    reportCollapsed(false);
  };

  const readScrollMetrics = (target: EventTarget | null) => {
    const viewportH = window.innerHeight || document.documentElement?.clientHeight || 0;
    if (!target || target === window || target === document || target === document.documentElement || target === document.body) {
      const root = document.scrollingElement ?? document.documentElement;
      const scrollTop = typeof window.scrollY === "number" ? window.scrollY : (root?.scrollTop ?? 0);
      const scrollHeight = root?.scrollHeight ?? 0;
      const clientHeight = viewportH || root?.clientHeight || 0;
      const maxScroll = Math.max(0, scrollHeight - clientHeight);
      return { target: window as EventTarget, scrollTop, maxScroll, eligible: scrollTop <= 0 || maxScroll > 40 };
    }
    if (target instanceof Element) {
      const scrollTop = target.scrollTop;
      const clientHeight = target.clientHeight;
      const scrollHeight = target.scrollHeight;
      const maxScroll = Math.max(0, scrollHeight - clientHeight);
      const eligible = scrollTop <= 0 || (clientHeight >= viewportH * 0.45 && maxScroll > 40);
      return { target: target as EventTarget, scrollTop, maxScroll, eligible };
    }
    return null;
  };

  const flushScroll = (): void => {
    scrollRaf = null;
    const metrics = readScrollMetrics(pendingScrollTarget);
    pendingScrollTarget = null;
    if (!metrics || !metrics.eligible) return;
    const effectiveTop =
      metrics.scrollTop > 0 && metrics.maxScroll > 0 ? Math.min(metrics.scrollTop, metrics.maxScroll) : metrics.scrollTop;
    const vh = window.innerHeight || 0;
    const viewportResized = lastViewportHeight !== 0 && vh !== lastViewportHeight;
    lastViewportHeight = vh;
    if ((viewportResized || nowMs() < ignoreResizeUntil) && effectiveTop > 0) {
      scrollCollapse.sync(effectiveTop, metrics.target);
      return;
    }
    reportCollapsed(scrollCollapse.update(effectiveTop, metrics.target));
  };

  const onScroll = (event: Event): void => {
    pendingScrollTarget = event.target ?? window;
    if (scrollRaf !== null) return;
    if (typeof requestAnimationFrame === "function") {
      scrollRaf = requestAnimationFrame(flushScroll);
    } else {
      flushScroll();
    }
  };

  addEventListener("scroll", onScroll, { passive: true });
  document.addEventListener("scroll", onScroll, { passive: true, capture: true });
  addEventListener(
    "resize",
    () => {
      lastViewportHeight = window.innerHeight || 0;
      ignoreResizeUntil = Math.max(ignoreResizeUntil, nowMs() + 280);
    },
    { passive: true },
  );
  addEventListener("popstate", resetScrollCollapse);

  const getRouteCtx = (): SiteRouteContext => ({
    siteBase,
    sandboxBase,
    shellOrigin,
    currentPath,
    currentSearch,
    currentHash,
  });

  const resolveRoute = (input: string | URL | null | undefined): ResolvedSiteRoute | null =>
    resolveSiteHistoryUrl(input, getRouteCtx());

  const syncFrameUrl = (): void => {
    syncingFrameUrl = true;
    try {
      origReplace.call(history, null, "", `${sandboxBase}${currentPath}${currentSearch}${currentHash}`);
    } catch {
      // Ignore History API restrictions in unusual frame states.
    } finally {
      syncingFrameUrl = false;
    }
  };

  const scrollToHash = (hash: string): void => {
    if (!hash || hash === "#") return;
    let id = hash.slice(1);
    try {
      id = decodeURIComponent(id);
    } catch {
      // Keep raw fragment if percent-decoding fails.
    }
    const el = id ? document.getElementById(id) || document.getElementsByName(id)[0] : null;
    if (el && typeof el.scrollIntoView === "function") el.scrollIntoView();
  };

  const fireHashchange = (oldHref: string, newHref: string): void => {
    suppressHashchange = true;
    try {
      dispatchEvent(
        new HashChangeEvent("hashchange", {
          oldURL: `${shellOrigin}${siteBase}${oldHref}`,
          newURL: `${shellOrigin}${siteBase}${newHref}`,
        }),
      );
    } catch {
      dispatchEvent(new Event("hashchange"));
    } finally {
      suppressHashchange = false;
    }
  };

  const getLocation = (): SiteLocation => ({
    path: currentPath,
    search: currentSearch,
    hash: currentHash,
    params: new URLSearchParams(currentSearch),
    href: `${currentPath}${currentSearch}${currentHash}`,
    state: currentState,
  });

  const listeners = new Set<(location: SiteLocation) => void>();
  const notify = (): void => {
    if (!listeners.size) return;
    const loc = getLocation();
    for (const fn of [...listeners]) {
      try {
        fn(loc);
      } catch (err) {
        setTimeout(() => {
          throw err;
        }, 0);
      }
    }
  };

  /** Passive metadata sync (DOMContentLoaded / pageshow / title) — omits `state` so Shell preserves `currentPageState`. */
  const reportMeta = (): void => {
    send({
      type: SITE_LOCATION_MESSAGE,
      mode: "replace",
      path: currentPath,
      search: currentSearch,
      hash: currentHash,
      title: document.title,
    });
  };

  /** Explicit history mutation (`pushState` / `replaceState` / `site.navigate` / hash anchor) — carries `state`. */
  const commitHistory = (mode: "push" | "replace", target: ResolvedSiteRoute, nextState: unknown): void => {
    const routeChanged = target.path !== currentPath || target.search !== currentSearch;
    stateMutated = true;
    currentPath = target.path;
    currentSearch = target.search;
    currentHash = stripReservedShellHash(target.hash);
    currentState = nextState;
    syncFrameUrl();
    if (routeChanged) resetScrollCollapse();
    send({
      type: SITE_LOCATION_MESSAGE,
      mode,
      path: currentPath,
      search: currentSearch,
      hash: currentHash,
      state: currentState,
      title: document.title,
    });
    notify();
  };

  const historyGo = (delta?: number): void => {
    const n = typeof delta === "number" ? Math.trunc(delta) : Number.parseInt(String(delta ?? 0), 10);
    if (Number.isFinite(n) && n !== 0) {
      send({ type: SITE_HISTORY_GO_MESSAGE, delta: Math.max(-50, Math.min(50, n)) });
    }
  };

  addEventListener("message", (event: MessageEvent) => {
    if (event.source !== parent || event.origin !== shellOrigin) return;
    const msg = event.data as Record<string, unknown> | null;
    if (!msg || msg.sandboxBase !== sandboxBase) return;
    if (!bridgeLoaded && msg.type === SITE_LOAD_BRIDGE_MESSAGE) {
      bridgeLoaded = true;
      const script = document.createElement("script");
      script.src = pageBridgeUrl;
      document.head.append(script);
    } else if (msg.type === SITE_APPEARANCE_MESSAGE) {
      if (msg.appearance === "dark" || msg.appearance === "light") {
        document.documentElement.dataset.flamingoAppearance = msg.appearance;
      } else {
        delete document.documentElement.dataset.flamingoAppearance;
      }
    } else if (msg.type === SITE_SCROLL_MESSAGE && msg.collapsed === false) {
      lastReportedCollapsed = false;
      ignoreResizeUntil = Math.max(ignoreResizeUntil, nowMs() + 280);
      scrollCollapse.expand();
    } else if (msg.type === SITE_HISTORY_INIT_MESSAGE) {
      if (!stateMutated && !stateInitializedFromName && currentState === null) {
        currentState = sanitizeSiteState(msg.state);
      }
    } else if (msg.type === SITE_POPSTATE_MESSAGE) {
      const prevPath = currentPath;
      const prevSearch = currentSearch;
      const prevHash = currentHash;
      stateMutated = true;
      currentPath = typeof msg.path === "string" && msg.path.startsWith("/") ? msg.path : "/";
      currentSearch = typeof msg.search === "string" && msg.search.startsWith("?") ? msg.search : "";
      currentHash = typeof msg.hash === "string" && msg.hash.startsWith("#") ? stripReservedShellHash(msg.hash) : "";
      currentState = sanitizeSiteState(msg.state);
      syncFrameUrl();
      resetScrollCollapse();
      notify();
      dispatchEvent(new PopStateEvent("popstate", { state: currentState }));
      if (prevPath === currentPath && prevSearch === currentSearch && prevHash !== currentHash) {
        fireHashchange(`${prevPath}${prevSearch}${prevHash}`, `${currentPath}${currentSearch}${currentHash}`);
        scrollToHash(currentHash);
      }
    } else {
      pageHost.handleMessage(msg);
    }
  });

  const log = (level: "debug" | "info" | "warn" | "error", message: string, stack?: string): void => {
    send({
      type: SITE_LOG_MESSAGE,
      entry: {
        level,
        message: stripSandboxUrls(message).slice(0, maxLogMessageLength),
        route: currentPath,
        ...(stack ? { stack: stripSandboxUrls(stack).slice(0, maxLogMessageLength) } : {}),
      },
    });
  };

  for (const [method, level] of CONSOLE_LEVEL_MAP) {
    const orig = console[method];
    console[method] = function (...args: unknown[]) {
      try {
        log(level, args.map(describeValue).join(" "));
      } catch {
        // Never break user console output.
      }
      return orig.apply(this, args);
    };
  }

  addEventListener("error", (event: ErrorEvent) => {
    const err = event.error;
    log(
      "error",
      err instanceof Error ? err.message : event.message || "Uncaught error",
      err instanceof Error
        ? err.stack
        : event.filename
          ? `${event.filename}:${event.lineno}:${event.colno}`
          : undefined,
    );
  });

  addEventListener("unhandledrejection", (event: PromiseRejectionEvent) => {
    const reason = event.reason;
    log(
      "error",
      `Unhandled rejection: ${reason instanceof Error ? reason.message : describeValue(reason)}`,
      reason instanceof Error ? reason.stack : undefined,
    );
  });

  for (const [method, mode] of [
    ["pushState", "push"],
    ["replaceState", "replace"],
  ] as const) {
    history[method] = function (state: unknown, _unused: string, url?: string | URL | null) {
      const target = resolveRoute(url);
      if (!target) {
        throw new DOMException(`Failed to execute '${method}' on 'History': URL is outside this site.`, "SecurityError");
      }
      const nextState = sanitizeSiteState(state);
      commitHistory(mode, target, nextState);
    };
  }

  try {
    Object.defineProperty(history, "state", {
      configurable: true,
      enumerable: true,
      get: () => currentState,
    });
  } catch {
    // Ignore if browser disallows redefining history.state.
  }

  history.back = () => historyGo(-1);
  history.forward = () => historyGo(1);
  history.go = historyGo;

  (globalThis as Record<symbol, unknown>)[Symbol.for("flamingo.siteHistory")] = Object.freeze({
    getLocation,
    back: () => historyGo(-1),
    forward: () => historyGo(1),
    go: historyGo,
    subscribe: (fn: (location: SiteLocation) => void) => {
      if (typeof fn !== "function") return () => {};
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    navigate: (to: string, options?: SiteNavigateOptions) => {
      const opts = options && typeof options === "object" ? options : {};
      const target = resolveRoute(to);
      if (!target) {
        throw new DOMException("Failed to execute 'navigate' on 'FlamingoSite': URL is outside this site.", "SecurityError");
      }
      const nextState = sanitizeSiteState(opts.state);
      if (opts.reload) {
        send({
          type: SITE_NAVIGATE_MESSAGE,
          path: target.path,
          search: target.search,
          hash: stripReservedShellHash(target.hash),
          replace: Boolean(opts.replace),
          state: nextState,
        });
      } else {
        commitHistory(opts.replace ? "replace" : "push", target, nextState);
      }
    },
  });

  const openElsewhere = (rawHref: string): boolean => {
    const classified = classifySiteLink(rawHref, getRouteCtx());
    if (classified.kind !== "external") return false;
    send({ type: SITE_OPEN_LINK_MESSAGE, url: classified.url });
    return true;
  };

  // Capture-phase external link guard: prevents sandbox-blocked top/popup navigation and triggers Shell link prompt.
  addEventListener(
    "click",
    (event: MouseEvent) => {
      const link = event.target instanceof Element ? event.target.closest("a[href]") : null;
      if (!link || event.defaultPrevented || link.hasAttribute("download")) return;
      const rawHref = link.getAttribute("href");
      if (rawHref !== null && openElsewhere(rawHref)) event.preventDefault();
    },
    true,
  );

  // Bubble-phase fallback for same-site multi-page / hash links; re-attached on DOMContentLoaded
  // so page SPA routers (including window-level click handlers registered during script execution) run first.
  const handleSameSiteClick = (event: MouseEvent): void => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
      return;
    }
    const link = event.target instanceof Element ? event.target.closest("a[href]") : null;
    if (!link || link.hasAttribute("download")) return;
    const rawHref = link.getAttribute("href");
    const classified = classifySiteLink(rawHref, getRouteCtx());
    if (classified.kind !== "same-site") return;
    const target = classified.target;
    event.preventDefault();
    const linkTarget = link.getAttribute("target");
    const isHashOnly =
      target.path === currentPath &&
      target.search === currentSearch &&
      (!linkTarget || linkTarget === "_self") &&
      (rawHref!.trim().startsWith("#") || target.hash !== currentHash);
    if (isHashOnly) {
      if (target.hash !== currentHash) {
        const prev = `${currentPath}${currentSearch}${currentHash}`;
        commitHistory("push", target, null);
        fireHashchange(prev, `${currentPath}${currentSearch}${currentHash}`);
      }
      scrollToHash(target.hash);
    } else {
      send({
        type: SITE_NAVIGATE_MESSAGE,
        path: target.path,
        search: target.search,
        hash: stripReservedShellHash(target.hash),
        replace: false,
      });
    }
  };
  addEventListener("click", handleSameSiteClick);

  window.open = (href?: string | URL) => {
    if (href !== undefined && String(href) !== "") openElsewhere(String(href));
    return null;
  };

  // Where Chromium's Navigation API is available, intercept same-site cross-document navigations
  // (skipping downloads, form submissions, hash changes, and external origins) so the Shell owns history.
  const navigationApi = (window as unknown as { navigation?: EventTarget }).navigation;
  if (navigationApi && typeof navigationApi.addEventListener === "function") {
    navigationApi.addEventListener("navigate", (rawEvent: Event) => {
      const event = rawEvent as NavigateEventLike;
      if (syncingFrameUrl || event.defaultPrevented || !event.canIntercept || !event.cancelable) return;
      if (event.hashChange || event.downloadRequest || event.formData) return;
      if (event.navigationType !== "push" && event.navigationType !== "replace") return;
      const destUrl = event.destination?.url;
      if (typeof destUrl !== "string" || !destUrl) return;
      let parsed: URL;
      try {
        parsed = new URL(destUrl);
      } catch {
        return;
      }
      if (parsed.origin !== shellOrigin) return;
      const targetPath = stripSiteBasePrefix(parsed.pathname, sandboxBase);
      if (targetPath === null) return;
      const targetHash = stripReservedShellHash(parsed.hash);
      if (
        event.navigationType === "replace" &&
        targetPath === currentPath &&
        parsed.search === currentSearch &&
        targetHash === currentHash
      ) {
        return;
      }
      event.preventDefault();
      send({
        type: SITE_NAVIGATE_MESSAGE,
        path: targetPath,
        search: parsed.search,
        hash: targetHash,
        replace: event.navigationType === "replace",
      });
    });
  }

  // Native hash changes (e.g. `location.hash = "#foo"`) push a real Shell history entry without clobbering unrelated state.
  addEventListener("hashchange", () => {
    resetScrollCollapse();
    if (suppressHashchange) return;
    const nextHash = stripReservedShellHash(location.hash || "");
    if (nextHash !== currentHash) {
      currentHash = nextHash;
      currentState = null;
      stateMutated = true;
      notify();
      send({
        type: SITE_LOCATION_MESSAGE,
        mode: "push",
        path: currentPath,
        search: currentSearch,
        hash: currentHash,
        title: document.title,
      });
    }
  });

  addEventListener("pagehide", () => send({ type: SITE_UNLOAD_MESSAGE }));
  addEventListener("pageshow", () => {
    resetScrollCollapse();
    reportMeta();
  });
  addEventListener("DOMContentLoaded", () => {
    // Re-attach at the end of window's bubble queue so page window click listeners run first.
    removeEventListener("click", handleSameSiteClick);
    addEventListener("click", handleSameSiteClick);
    reportMeta();
    // The whole head: a script can give the page a `<title>` element of its own, as React does.
    let title = document.title;
    new MutationObserver(() => {
      if (document.title === title) return;
      title = document.title;
      reportMeta();
    }).observe(document.head, { childList: true, characterData: true, subtree: true });
  });

  send({ type: SITE_READY_MESSAGE });
}
