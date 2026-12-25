import { formatSiteError, type SiteError } from "@flamingo/protocol";
import { escapeHtml } from "../html.ts";

/** Lines shown above the one at fault. */
const LINES_BEFORE = 2;
/** Longer lines are nobody's own writing, and would hide the place in them. */
const MAX_LINE_LENGTH = 300;

/** The page in place of an app that does not compile: what is wrong, and where. */
export function renderErrorPage(errors: readonly SiteError[], sourceOf: (error: SiteError) => string | undefined, reloads: boolean): string {
  const count = errors.length === 1 ? "An error keeps" : `${errors.length} errors keep`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Not compiled</title>
<link rel="stylesheet" href="/__flamingo/ui.css">
<style>
  h1 { margin: 0; font-size: 1.25rem; line-height: 1.3; }
  p { margin: 0; line-height: 1.5; }
  .note { color: var(--muted-foreground); }
  .place { font-family: var(--font-mono, ui-monospace, monospace); font-size: 13px; overflow-wrap: anywhere; color: var(--destructive); }
  pre { margin: 0; padding: 12px; overflow-x: auto; border-radius: var(--radius); background: var(--muted); font: 13px/1.6 var(--font-mono, ui-monospace, monospace); tab-size: 2; }
  .number { display: inline-block; min-width: 2ch; margin-right: 2ch; text-align: right; color: var(--muted-foreground); user-select: none; }
  .caret { color: var(--destructive); font-weight: 700; }
</style>
</head>
<body>
<main class="fl-page fl-stack" style="--fl-page-max: 52rem;">
  <header class="fl-stack fl-stack-xs" role="alert">
    <h1>${count} this page from showing</h1>
    ${reloads ? '<p class="note">Fix it and save: the page comes back by itself.</p>' : '<p class="note">Fix it, then reload the page.</p>'}
  </header>
${errors.map((error) => renderError(error, sourceOf(error))).join("\n")}
</main>
<script>console.error(${JSON.stringify(errors.map(formatSiteError).join("\n")).replaceAll("<", "\\u003c")});</script>
</body>
</html>
`;
}

function renderError({ path, line, column = 1, message, hint }: SiteError, source: string | undefined): string {
  const place = line === undefined ? path : `${path}:${line}:${column}`;
  const excerpt = line === undefined || source === undefined ? "" : renderExcerpt(source, line, column);
  return `  <section class="fl-card fl-stack fl-stack-sm">
    <p class="place">${escapeHtml(place)}</p>
    <p>${escapeHtml(message)}</p>
    ${excerpt}${hint ? `<p class="note">${escapeHtml(hint)}</p>` : ""}
  </section>`;
}

/** The line at fault and those before it, with a mark under the column. */
function renderExcerpt(source: string, line: number, column: number): string {
  const lines = source.split(/\r\n|\n|\r/);
  const first = Math.max(line - LINES_BEFORE, 1);
  const shown = lines.slice(first - 1, line);
  if (shown.length === 0 || shown.some((text) => text.length > MAX_LINE_LENGTH)) return "";
  const width = String(line).length;
  const row = (number: string, text: string) => `<span class="number">${number.padStart(width)}</span>${text}`;
  // Tabs stay tabs, so that the mark is as far in as what it marks.
  const indent = [...shown.at(-1)!].slice(0, column - 1).map((character) => (character === "\t" ? "\t" : " ")).join("");
  const rows = shown.map((text, i) => row(String(first + i), escapeHtml(text)));
  return `<pre>${[...rows, row("", `${indent}<span class="caret">^</span>`)].join("\n")}</pre>\n    `;
}
