import { SHELL_SCRIPT_URL } from "../bundles.ts";
import { SITE_SANDBOX_FLAGS } from "../security.ts";
import {
  SANDBOX_EXPIRED_MESSAGE,
  SHELL_CONFIG_ELEMENT_ID,
  SITE_FRAME_ELEMENT_ID,
  type ShellConfig,
} from "../shell-config.ts";
import { buildSandboxBootstrapScript } from "./sandbox-bootstrap.ts";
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
  emulatorBarUrl?: string,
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
  position: fixed; left: 0; right: 0; bottom: var(--flamingo-footer-height, 0px); top: var(--flamingo-chrome-height, 0px);
  width: 100%; height: calc(100% - var(--flamingo-chrome-height, 0px) - var(--flamingo-footer-height, 0px)); border: 0; display: block;
  transition: top 200ms cubic-bezier(0.22, 1, 0.36, 1), height 200ms cubic-bezier(0.22, 1, 0.36, 1), width 180ms cubic-bezier(0.2, 0, 0, 1);
}
@media (prefers-reduced-motion: reduce) {
  #${SITE_FRAME_ELEMENT_ID} {
    transition: none;
  }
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
<script src="${SHELL_SCRIPT_URL}" defer></script>${emulatorBarUrl ? `\n<script src="${escapeHtml(emulatorBarUrl)}" defer></script>` : ""}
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
  const injected = `${themeMarkup}${buildSandboxBootstrapScript(bases)}`;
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
