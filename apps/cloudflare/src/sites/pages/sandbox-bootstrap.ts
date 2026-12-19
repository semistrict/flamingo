import {
  MAX_LOG_MESSAGE_LENGTH, SANDBOX_URL_IN_TEXT, SITE_APPEARANCE_MESSAGE, SITE_HISTORY_GO_MESSAGE,
  SITE_HISTORY_INIT_MESSAGE, SITE_LOAD_BRIDGE_MESSAGE, SITE_LOCATION_MESSAGE, SITE_LOG_MESSAGE,
  SITE_NAVIGATE_MESSAGE, SITE_OPEN_LINK_MESSAGE, SITE_POPSTATE_MESSAGE, SITE_READY_MESSAGE, SITE_UNLOAD_MESSAGE,
} from "@flamingo/protocol";
import { PAGE_BRIDGE_SCRIPT_URL } from "../bundles.ts";

const VIRTUAL_ORIGIN = "https://flamingo.invalid";
const SCHEME_OR_PROTO_REL_RE = /^(?:[a-zA-Z][a-zA-Z0-9+.-]*:|\/\/)/;
export const RESERVED_SHELL_HASH_RE = /^#(?:fl-comment|fl-view|flamingo-view)=/i;
export const MAX_HISTORY_STATE_BYTES = 128 * 1024;

export interface ResolvedSiteRoute { path: string; search: string; hash: string }
export interface SiteRouteContext {
  siteBase: string; sandboxBase: string; shellOrigin: string;
  currentPath: string; currentSearch: string; currentHash: string;
}
export type ClassifiedSiteLink =
  | { kind: "same-site"; target: ResolvedSiteRoute }
  | { kind: "external"; url: string }
  | { kind: "ignore" };

export const isReservedShellHash = (hash: string): boolean => RESERVED_SHELL_HASH_RE.test(hash);
export const stripReservedShellHash = (hash: string): string => (isReservedShellHash(hash) ? "" : hash);

function stripBasePrefix(pathname: string, base: string): string | null {
  if (!base) return null;
  if (pathname === base) return "/";
  return pathname.startsWith(`${base}/`) ? pathname.slice(base.length) || "/" : null;
}

export function extractInitialSitePath(pathname: string, sandboxBase: string): string {
  return stripBasePrefix(pathname, sandboxBase) ?? (pathname.startsWith("/") ? pathname || "/" : "/");
}

/**
 * Strictly resolve a URL for `history.pushState`/`replaceState`/`site.navigate` or `<a href>`.
 * Returns `null` for cross-origin URLs or same-origin URLs outside both `sandboxBase` and `siteBase`.
 */
export function resolveSiteHistoryUrl(
  input: string | URL | null | undefined,
  ctx: SiteRouteContext,
): ResolvedSiteRoute | null {
  const raw = input === undefined || input === null ? "" : input instanceof URL ? input.href : String(input);
  if (raw === "") {
    return { path: ctx.currentPath, search: ctx.currentSearch, hash: stripReservedShellHash(ctx.currentHash) };
  }
  const trimmed = raw.trim();
  if (SCHEME_OR_PROTO_REL_RE.test(trimmed)) {
    try {
      const parsed = new URL(trimmed, ctx.shellOrigin);
      if (parsed.origin !== ctx.shellOrigin) return null;
      const path = stripBasePrefix(parsed.pathname, ctx.sandboxBase) ?? stripBasePrefix(parsed.pathname, ctx.siteBase);
      return path === null ? null : { path, search: parsed.search, hash: stripReservedShellHash(parsed.hash) };
    } catch { return null; }
  }
  try {
    const parsed = new URL(trimmed, `${VIRTUAL_ORIGIN}${ctx.currentPath}${ctx.currentSearch}${ctx.currentHash}`);
    if (parsed.origin !== VIRTUAL_ORIGIN) return null;
    const path = stripBasePrefix(parsed.pathname, ctx.sandboxBase) ?? (parsed.pathname || "/");
    return { path, search: parsed.search, hash: stripReservedShellHash(parsed.hash) };
  } catch { return null; }
}

export function classifySiteLink(rawHref: string | null, ctx: SiteRouteContext): ClassifiedSiteLink {
  if (rawHref === null) return { kind: "ignore" };
  const target = resolveSiteHistoryUrl(rawHref, ctx);
  if (target) return { kind: "same-site", target };
  try {
    const parsed = new URL(rawHref.trim(), ctx.shellOrigin);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") return { kind: "external", url: parsed.href };
  } catch {}
  return { kind: "ignore" };
}

/** Generate the inline `<head>` bootstrap script injected into every sandboxed HTML page. */
export function buildSandboxBootstrapScript(bases: {
  siteBase: string;
  sandboxBase: string;
  pageBridge?: boolean;
}): string {
  const pageBridgeTag = bases.pageBridge ? `<script src="${PAGE_BRIDGE_SCRIPT_URL}" defer></script>` : "";
  const j = JSON.stringify;
  return `<script>(() => {
  const SITE_BASE = ${j(bases.siteBase)};
  const SANDBOX_BASE = ${j(bases.sandboxBase)};
  const VIRTUAL = ${j(VIRTUAL_ORIGIN)};
  const SCHEME_RE = new RegExp(${j(SCHEME_OR_PROTO_REL_RE.source)});
  const RESERVED_HASH_RE = new RegExp(${j(RESERVED_SHELL_HASH_RE.source)}, "i");
  const stripReservedHash = (h) => (RESERVED_HASH_RE.test(h) ? "" : h);
  const stripBase = (p, b) => (!b ? null : p === b ? "/" : p.startsWith(b + "/") ? p.slice(b.length) || "/" : null);
  let currentPath = stripBase(location.pathname, SANDBOX_BASE) ?? (location.pathname.startsWith("/") ? location.pathname || "/" : "/");
  let currentSearch = location.search || "", currentHash = stripReservedHash(location.hash || ""), currentState = null;
  let stateMutated = false, suppressHashchange = false;
  if (window.top === window) { location.replace(SITE_BASE + currentPath + currentSearch + location.hash); return; }
  const shellOrigin = new URL(location.href).origin, origReplace = history.replaceState;
  const enc = typeof TextEncoder === "function" ? new TextEncoder() : null;
  let bridgeLoaded = ${Boolean(bases.pageBridge)};
  const send = (msg) => parent.postMessage({ ...msg, sandboxBase: SANDBOX_BASE }, shellOrigin);
  const resolveRoute = (input) => {
    const raw = input === undefined || input === null ? "" : input instanceof URL ? input.href : String(input);
    if (raw === "") return { path: currentPath, search: currentSearch, hash: currentHash };
    const trimmed = raw.trim();
    if (SCHEME_RE.test(trimmed)) {
      try {
        const u = new URL(trimmed, shellOrigin);
        if (u.origin !== shellOrigin) return null;
        const p = stripBase(u.pathname, SANDBOX_BASE) ?? stripBase(u.pathname, SITE_BASE);
        return p === null ? null : { path: p, search: u.search, hash: stripReservedHash(u.hash) };
      } catch { return null; }
    }
    try {
      const u = new URL(trimmed, VIRTUAL + currentPath + currentSearch + currentHash);
      if (u.origin !== VIRTUAL) return null;
      return { path: stripBase(u.pathname, SANDBOX_BASE) ?? (u.pathname || "/"), search: u.search, hash: stripReservedHash(u.hash) };
    } catch { return null; }
  };
  const cloneState = (val) => {
    const c = val === undefined ? null : structuredClone(val);
    if (c !== null) {
      let json; try { json = JSON.stringify(c); } catch {}
      if (typeof json === "string" && (enc ? enc.encode(json).byteLength : json.length) > ${MAX_HISTORY_STATE_BYTES}) {
        throw new DOMException("History state exceeds maximum size (128 KiB).", "DataCloneError");
      }
    }
    return c;
  };
  const syncFrameUrl = () => { try { origReplace.call(history, null, "", SANDBOX_BASE + currentPath + currentSearch + currentHash); } catch {} };
  const scrollToHash = (h) => {
    if (!h || h === "#") return;
    let id = h.slice(1); try { id = decodeURIComponent(id); } catch {}
    const el = id && (document.getElementById(id) || document.getElementsByName(id)[0]);
    if (el && typeof el.scrollIntoView === "function") el.scrollIntoView();
  };
  const fireHashchange = (oldHref, newHref) => {
    suppressHashchange = true;
    try { dispatchEvent(new HashChangeEvent("hashchange", { oldURL: shellOrigin + SITE_BASE + oldHref, newURL: shellOrigin + SITE_BASE + newHref })); }
    catch { dispatchEvent(new Event("hashchange")); }
    finally { suppressHashchange = false; }
  };
  const getLocation = () => ({ path: currentPath, search: currentSearch, hash: currentHash, params: new URLSearchParams(currentSearch), href: currentPath + currentSearch + currentHash, state: currentState });
  const listeners = new Set();
  const notify = () => {
    if (!listeners.size) return;
    const loc = getLocation();
    for (const fn of [...listeners]) { try { fn(loc); } catch (err) { setTimeout(() => { throw err; }, 0); } }
  };
  const report = (mode = "replace") =>
    send({ type: ${j(SITE_LOCATION_MESSAGE)}, mode, path: currentPath, search: currentSearch, hash: currentHash, state: currentState, title: document.title });
  const commitHistory = (mode, target, nextState) => {
    stateMutated = true; currentPath = target.path; currentSearch = target.search; currentHash = stripReservedHash(target.hash); currentState = nextState;
    syncFrameUrl(); report(mode); notify();
  };
  const historyGo = (delta) => {
    const n = typeof delta === "number" ? Math.trunc(delta) : Number.parseInt(String(delta ?? 0), 10);
    if (Number.isFinite(n) && n !== 0) send({ type: ${j(SITE_HISTORY_GO_MESSAGE)}, delta: Math.max(-50, Math.min(50, n)) });
  };
  addEventListener("message", (event) => {
    if (event.source !== parent || event.origin !== shellOrigin) return;
    const msg = event.data;
    if (!msg || msg.sandboxBase !== SANDBOX_BASE) return;
    if (!bridgeLoaded && msg.type === ${j(SITE_LOAD_BRIDGE_MESSAGE)}) {
      bridgeLoaded = true; const s = document.createElement("script"); s.src = ${j(PAGE_BRIDGE_SCRIPT_URL)}; document.head.append(s);
    } else if (msg.type === ${j(SITE_APPEARANCE_MESSAGE)}) {
      if (msg.appearance === "dark" || msg.appearance === "light") document.documentElement.dataset.flamingoAppearance = msg.appearance;
      else delete document.documentElement.dataset.flamingoAppearance;
    } else if (msg.type === ${j(SITE_HISTORY_INIT_MESSAGE)}) {
      if (!stateMutated) currentState = msg.state === undefined ? null : msg.state;
    } else if (msg.type === ${j(SITE_POPSTATE_MESSAGE)}) {
      const prevPath = currentPath, prevSearch = currentSearch, prevHash = currentHash;
      stateMutated = true;
      currentPath = typeof msg.path === "string" && msg.path.startsWith("/") ? msg.path : "/";
      currentSearch = typeof msg.search === "string" && msg.search.startsWith("?") ? msg.search : "";
      currentHash = typeof msg.hash === "string" && msg.hash.startsWith("#") ? stripReservedHash(msg.hash) : "";
      currentState = msg.state === undefined ? null : msg.state;
      syncFrameUrl(); notify(); dispatchEvent(new PopStateEvent("popstate", { state: currentState }));
      if (prevPath === currentPath && prevSearch === currentSearch && prevHash !== currentHash) {
        fireHashchange(prevPath + prevSearch + prevHash, currentPath + currentSearch + currentHash);
        scrollToHash(currentHash);
      }
    }
  });
  const describe = (v) => (typeof v === "string" ? v : v instanceof Error ? v.stack || String(v) : (() => { try { return JSON.stringify(v) ?? String(v); } catch { return String(v); } })());
  const SANDBOX_URL = new RegExp(${j(SANDBOX_URL_IN_TEXT.source)}, "g");
  const stripSandbox = (v) => String(v).replace(SANDBOX_URL, (_m, slash) => slash || "/");
  const log = (level, message, stack) =>
    send({ type: ${j(SITE_LOG_MESSAGE)}, entry: { level, message: stripSandbox(message).slice(0, ${MAX_LOG_MESSAGE_LENGTH}), route: currentPath, ...(stack ? { stack: stripSandbox(stack).slice(0, ${MAX_LOG_MESSAGE_LENGTH}) } : {}) } });
  for (const [m, level] of [["debug", "debug"], ["log", "info"], ["info", "info"], ["warn", "warn"], ["error", "error"]]) {
    const orig = console[m];
    console[m] = function (...args) { try { log(level, args.map(describe).join(" ")); } catch {} return orig.apply(this, args); };
  }
  addEventListener("error", (e) => { const err = e.error; log("error", err instanceof Error ? err.message : e.message || "Uncaught error", err instanceof Error ? err.stack : e.filename ? e.filename + ":" + e.lineno + ":" + e.colno : undefined); });
  addEventListener("unhandledrejection", (e) => { const r = e.reason; log("error", "Unhandled rejection: " + (r instanceof Error ? r.message : describe(r)), r instanceof Error ? r.stack : undefined); });
  for (const [method, mode] of [["pushState", "push"], ["replaceState", "replace"]]) {
    history[method] = function (state, _unused, url) {
      const nextState = cloneState(state), target = resolveRoute(url);
      if (!target) throw new DOMException("Failed to execute '" + method + "' on 'History': URL is outside this site.", "SecurityError");
      commitHistory(mode, target, nextState);
    };
  }
  try { Object.defineProperty(history, "state", { configurable: true, enumerable: true, get: () => currentState }); } catch {}
  history.back = () => historyGo(-1); history.forward = () => historyGo(1); history.go = historyGo;
  globalThis[Symbol.for("flamingo.siteHistory")] = Object.freeze({
    getLocation, back: () => historyGo(-1), forward: () => historyGo(1), go: historyGo,
    subscribe: (fn) => (typeof fn !== "function" ? () => {} : (listeners.add(fn), () => { listeners.delete(fn); })),
    navigate: (to, options) => {
      const opts = options && typeof options === "object" ? options : {}, target = resolveRoute(to);
      if (!target) throw new DOMException("Failed to execute 'navigate' on 'FlamingoSite': URL is outside this site.", "SecurityError");
      const nextState = cloneState(opts.state);
      if (opts.reload) send({ type: ${j(SITE_NAVIGATE_MESSAGE)}, path: target.path, search: target.search, hash: stripReservedHash(target.hash), replace: Boolean(opts.replace), state: nextState });
      else commitHistory(opts.replace ? "replace" : "push", target, nextState);
    },
  });
  const openElsewhere = (rawHref) => {
    if (resolveRoute(rawHref)) return false;
    try {
      const u = new URL(String(rawHref).trim(), shellOrigin);
      if (u.protocol !== "http:" && u.protocol !== "https:") return false;
      send({ type: ${j(SITE_OPEN_LINK_MESSAGE)}, url: u.href }); return true;
    } catch { return false; }
  };
  addEventListener("click", (e) => {
    const link = e.target instanceof Element ? e.target.closest("a[href]") : null;
    if (!link || e.defaultPrevented || link.hasAttribute("download")) return;
    const rawHref = link.getAttribute("href");
    if (rawHref !== null && openElsewhere(rawHref)) e.preventDefault();
  }, true);
  addEventListener("click", (e) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const link = e.target instanceof Element ? e.target.closest("a[href]") : null;
    if (!link || link.hasAttribute("download")) return;
    const rawHref = link.getAttribute("href"), target = rawHref !== null ? resolveRoute(rawHref) : null;
    if (!target) return;
    e.preventDefault();
    const isHashOnly = target.path === currentPath && target.search === currentSearch && (!link.target || link.target === "_self") && (rawHref.trim().startsWith("#") || target.hash !== currentHash);
    if (isHashOnly) {
      if (target.hash !== currentHash) { const prev = currentPath + currentSearch + currentHash; commitHistory("push", target, null); fireHashchange(prev, currentPath + currentSearch + currentHash); }
      scrollToHash(target.hash);
    } else {
      send({ type: ${j(SITE_NAVIGATE_MESSAGE)}, path: target.path, search: target.search, hash: stripReservedHash(target.hash), replace: false });
    }
  });
  window.open = (href) => { if (href !== undefined && href !== "") openElsewhere(String(href)); return null; };
  addEventListener("hashchange", () => {
    if (suppressHashchange) return;
    const nextHash = stripReservedHash(location.hash || "");
    if (nextHash !== currentHash) { currentHash = nextHash; notify(); }
    report("replace");
  });
  addEventListener("pagehide", () => send({ type: ${j(SITE_UNLOAD_MESSAGE)} }));
  addEventListener("pageshow", () => report("replace"));
  addEventListener("DOMContentLoaded", () => {
    report("replace");
    const t = document.querySelector("title");
    if (t) new MutationObserver(() => report("replace")).observe(t, { childList: true, characterData: true, subtree: true });
  });
  send({ type: ${j(SITE_READY_MESSAGE)} });
})();</script>${pageBridgeTag}`;
}
