import {
  MAX_LOG_MESSAGE_LENGTH,
  SANDBOX_URL_IN_TEXT,
  SITE_APPEARANCE_MESSAGE,
  SITE_LOAD_BRIDGE_MESSAGE,
  SITE_LOCATION_MESSAGE,
  SITE_LOG_MESSAGE,
  SITE_OPEN_LINK_MESSAGE,
  SITE_READY_MESSAGE,
  SITE_UNLOAD_MESSAGE,
} from "@flamingo/protocol";
import { PAGE_BRIDGE_SCRIPT_URL, SHELL_SCRIPT_URL } from "../bundles.ts";
import { SITE_SANDBOX_FLAGS } from "../security.ts";
import {
  SANDBOX_EXPIRED_MESSAGE,
  SHELL_CONFIG_ELEMENT_ID,
  SITE_FRAME_ELEMENT_ID,
  type ShellConfig,
} from "../shell-config.ts";
import { escapeHtml, jsonForScript } from "./shared.ts";

export function renderShell(
  config: ShellConfig,
  sandboxUrl: string,
  shellBg: { background: string; lightBackground?: string } = {
    background: config.chrome ? "#0f101a" : "#fff",
  },
  shellThemeMarkup = "",
  canonicalUrl?: string,
  pageTitle?: string,
): string {
  const trimmedPageTitle = pageTitle?.trim();
  const displayTitle =
    trimmedPageTitle && trimmedPageTitle.toLowerCase() !== config.databaseName.trim().toLowerCase()
      ? `${trimmedPageTitle} · ${config.databaseName}`
      : (trimmedPageTitle || config.databaseName);
  const title = escapeHtml(displayTitle);
  const canonicalTag = canonicalUrl ? `\n<link rel="canonical" href="${escapeHtml(canonicalUrl)}">` : "";
  const lightRule = shellBg.lightBackground
    ? `@media (prefers-color-scheme: light) { html:not([data-flamingo-appearance="dark"]), html:not([data-flamingo-appearance="dark"]) body { background: ${shellBg.lightBackground}; } }\n` +
      `html[data-flamingo-appearance="light"], html[data-flamingo-appearance="light"] body { background: ${shellBg.lightBackground}; }\n` +
      `html[data-flamingo-appearance="dark"], html[data-flamingo-appearance="dark"] body { background: ${shellBg.background}; }\n`
    : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">${canonicalTag}
<link rel="preload" as="script" href="${SHELL_SCRIPT_URL}" fetchpriority="high">
<link rel="icon" href="/favicon-192x192.png?v=2" sizes="192x192" type="image/png">
<link rel="icon" href="/favicon-32x32.png?v=2" sizes="32x32" type="image/png">
<link rel="icon" href="/favicon.ico?v=2" sizes="any">
<link rel="apple-touch-icon" href="/apple-touch-icon.png?v=2">
<title>${title}</title>
${shellThemeMarkup}
<style>
html, body { margin: 0; height: 100%; height: 100dvh; overflow: hidden; background: ${shellBg.background}; }
${lightRule}#${SITE_FRAME_ELEMENT_ID} {
  position: fixed; left: 0; right: 0; bottom: 0; top: var(--flamingo-chrome-height, 0px);
  width: 100%; height: calc(100% - var(--flamingo-chrome-height, 0px)); border: 0; display: block;
  transition: width 180ms cubic-bezier(0.2, 0, 0, 1);
}
@media (min-width: 820px) {
  #${SITE_FRAME_ELEMENT_ID} {
    width: calc(100% - var(--flamingo-comments-sidebar-width, 0px));
  }
}
</style>
</head>
<body>
<iframe id="${SITE_FRAME_ELEMENT_ID}" title="${title}" sandbox="${SITE_SANDBOX_FLAGS}" allow="clipboard-write; fullscreen" data-src="${escapeHtml(sandboxUrl)}"></iframe>
<script type="application/json" id="${SHELL_CONFIG_ELEMENT_ID}">${jsonForScript(config)}</script>
<script src="${SHELL_SCRIPT_URL}" defer></script>
</body>
</html>
`;
}

/**
 * Script added to every sandboxed HTML page, before the page's own scripts:
 * - opened directly (not framed by the shell): go to the shell URL instead;
 * - framed: report the page's location and title to the shell, which mirrors them in the
 *   address bar (including client-side routing via the History API).
 */
export function injectSandboxBootstrap(
  html: string,
  bases: { siteBase: string; sandboxBase: string; pageBridge?: boolean },
  themeMarkup = "",
): string {
  const pageBridgeTag = bases.pageBridge
    ? `<script src="${PAGE_BRIDGE_SCRIPT_URL}" defer></script>`
    : "";
  const script = `<script>(() => {
  const SITE_BASE = ${JSON.stringify(bases.siteBase)};
  const SANDBOX_BASE = ${JSON.stringify(bases.sandboxBase)};
  const route = () => (location.pathname.startsWith(SANDBOX_BASE) ? location.pathname.slice(SANDBOX_BASE.length) : location.pathname) || "/";
  if (window.top === window) {
    location.replace(SITE_BASE + route() + location.search + location.hash);
    return;
  }
  const shellOrigin = new URL(location.href).origin;
  let bridgeLoaded = ${Boolean(bases.pageBridge)};
  const send = (message) => parent.postMessage({ ...message, sandboxBase: SANDBOX_BASE }, shellOrigin);
  addEventListener("message", (event) => {
    if (event.source !== parent || event.origin !== shellOrigin) return;
    const msg = event.data;
    if (!msg || msg.sandboxBase !== SANDBOX_BASE) return;
    if (!bridgeLoaded && msg.type === ${JSON.stringify(SITE_LOAD_BRIDGE_MESSAGE)}) {
      bridgeLoaded = true;
      const script = document.createElement("script");
      script.src = ${JSON.stringify(PAGE_BRIDGE_SCRIPT_URL)};
      document.head.append(script);
    }
    if (msg.type !== ${JSON.stringify(SITE_APPEARANCE_MESSAGE)}) return;
    if (msg.appearance === "dark" || msg.appearance === "light") {
      document.documentElement.dataset.flamingoAppearance = msg.appearance;
    } else {
      delete document.documentElement.dataset.flamingoAppearance;
    }
  });
  // Console output and uncaught errors go to the database log (the shell batches and sends them).
  const describe = (value) => {
    if (typeof value === "string") return value;
    if (value instanceof Error) return value.stack || String(value);
    try {
      return JSON.stringify(value) ?? String(value);
    } catch {
      return String(value);
    }
  };
  // Built from the pattern's source: a regex literal written here would lose its backslashes to this template.
  const SANDBOX_URL = new RegExp(${JSON.stringify(SANDBOX_URL_IN_TEXT.source)}, "g");
  const stripSandbox = (value) => String(value).replace(SANDBOX_URL, (_m, slash) => slash || "/");
  const log = (level, message, stack) =>
    send({ type: ${JSON.stringify(SITE_LOG_MESSAGE)}, entry: { level, message: stripSandbox(message).slice(0, ${MAX_LOG_MESSAGE_LENGTH}), route: route(), ...(stack ? { stack: stripSandbox(stack).slice(0, ${MAX_LOG_MESSAGE_LENGTH}) } : {}) } });
  for (const [method, level] of [["debug", "debug"], ["log", "info"], ["info", "info"], ["warn", "warn"], ["error", "error"]]) {
    const original = console[method];
    console[method] = function (...args) {
      try {
        log(level, args.map(describe).join(" "));
      } catch {}
      return original.apply(this, args);
    };
  }
  addEventListener("error", (event) => {
    const error = event.error;
    log("error", error instanceof Error ? error.message : event.message || "Uncaught error", error instanceof Error ? error.stack : event.filename ? event.filename + ":" + event.lineno + ":" + event.colno : undefined);
  });
  addEventListener("unhandledrejection", (event) => {
    const reason = event.reason;
    log("error", "Unhandled rejection: " + (reason instanceof Error ? reason.message : describe(reason)), reason instanceof Error ? reason.stack : undefined);
  });
  send({ type: ${JSON.stringify(SITE_READY_MESSAGE)} });
  const report = () =>
    send({ type: ${JSON.stringify(SITE_LOCATION_MESSAGE)}, path: route(), search: location.search, hash: location.hash, title: document.title });
  for (const method of ["pushState", "replaceState"]) {
    const original = history[method];
    history[method] = function (...args) {
      const result = original.apply(this, args);
      report();
      return result;
    };
  }
  // The page cannot leave its frame: links elsewhere and window.open go to the shell, which asks the viewer.
  const openElsewhere = (href) => {
    const url = new URL(href, location.href);
    if (url.origin === shellOrigin && url.pathname.startsWith(SANDBOX_BASE + "/")) return false;
    send({ type: ${JSON.stringify(SITE_OPEN_LINK_MESSAGE)}, url: url.origin === shellOrigin && url.pathname.startsWith(SANDBOX_BASE) ? SITE_BASE : url.href });
    return true;
  };
  addEventListener(
    "click",
    (event) => {
      const link = event.target instanceof Element ? event.target.closest("a[href]") : null;
      if (!link || event.defaultPrevented || link.hasAttribute("download")) return;
      if (openElsewhere(link.href)) {
        event.preventDefault();
      } else if (link.target && link.target !== "_self") {
        // No new windows from the sandbox: open the site's own pages in place.
        event.preventDefault();
        location.assign(link.href);
      }
    },
    true,
  );
  window.open = (href) => {
    if (href !== undefined && href !== "") openElsewhere(String(href));
    return null;
  };
  addEventListener("popstate", report);
  addEventListener("hashchange", report);
  addEventListener("pagehide", () => send({ type: ${JSON.stringify(SITE_UNLOAD_MESSAGE)} }));
  addEventListener("DOMContentLoaded", () => {
    report();
    const title = document.querySelector("title");
    if (title) new MutationObserver(report).observe(title, { childList: true, characterData: true, subtree: true });
  });
})();</script>${pageBridgeTag}`;
  const injected = `${themeMarkup}${script}`;
  const scan = blankNonMarkup(html);
  const head = /<head(?:\s(?:[^"'<>]|"[^"]*"|'[^']*')*)?>/i.exec(scan);
  if (head) return insertAt(html, head.index + head[0].length, injected);
  const root = /<html(?:\s(?:[^"'<>]|"[^"]*"|'[^']*')*)?>/i.exec(scan);
  if (root) return insertAt(html, root.index + root[0].length, `<head>${injected}</head>`);
  const doctype = /^\s*<!doctype[^>]*>/i.exec(html);
  return doctype ? insertAt(html, doctype[0].length, `<head>${injected}</head>`) : `<head>${injected}</head>${html}`;
}

function blankNonMarkup(html: string): string {
  return html.replace(
    /<!--[\s\S]*?(?:-->|$)|<(script|style|textarea|title|xmp|iframe|noembed|noframes|noscript)\b[\s\S]*?(?:<\/\1\s*>|$)/gi,
    (match) => " ".repeat(match.length),
  );
}

function insertAt(text: string, index: number, insert: string): string {
  return text.slice(0, index) + insert + text.slice(index);
}

export function expiredSandboxHtml(): string {
  return `<!doctype html><meta charset="utf-8"><title>Expired</title>
<p>This page link has expired. Reload the page.</p>
<script>
if (window.top !== window) {
  const sandboxBase = (/^\\/sandbox\\/[^/]+/.exec(location.pathname) || [""])[0];
  parent.postMessage({ type: ${JSON.stringify(SANDBOX_EXPIRED_MESSAGE)}, sandboxBase }, new URL(location.href).origin);
}
</script>`;
}
