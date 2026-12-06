/**
 * Zero-dependency, Workers-safe HTML validator and Flamingo sandbox linter for `flamingo:pages`.
 *
 * Designed for high signal and zero false positives:
 * - Errors block page creation, updates, partial `assets_edit` patches, `pages push`, and `sync`
 *   unless explicitly overridden (`ignoreHtmlErrors: true` / `--no-lint`).
 * - Warnings are advisory and never block.
 */

export type HtmlLintSeverity = "error" | "warning";

export interface HtmlLintDiagnostic {
  rule: string;
  severity: HtmlLintSeverity;
  message: string;
  line: number;
  column: number;
  hint?: string;
}

export interface HtmlLintResult {
  valid: boolean;
  errors: HtmlLintDiagnostic[];
  warnings: HtmlLintDiagnostic[];
}

const VOID_ELEMENTS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

/** Elements where HTML5 allows omitting the closing tag (so leaving them open is not a hard syntax error). */
const OPTIONAL_CLOSE_ELEMENTS = new Set([
  "p",
  "li",
  "dt",
  "dd",
  "option",
  "optgroup",
  "tr",
  "td",
  "th",
  "thead",
  "tbody",
  "tfoot",
  "colgroup",
  "rt",
  "rp",
  "html",
  "head",
  "body",
]);

/** Raw-text / escapable-raw-text tags whose content is not parsed as nested HTML tags. */
const RAW_TEXT_ELEMENTS = new Set(["script", "style", "textarea", "title", "xmp"]);

/** Foreign-content containers (SVG / MathML) where `<tag />` self-closing syntax is valid on any tag. */
const FOREIGN_CONTAINERS = new Set(["svg", "math"]);

/** Root-relative URL prefixes that Flamingo's edge serves intentionally for sandboxed pages. */
const ALLOWED_ROOT_RELATIVE_PREFIXES = ["/__flamingo/", "/npm/", "/fonts/", "/v1/", "/sites/"];

function isAllowedRootRelative(url: string): boolean {
  if (url === "/" || url.startsWith("/#") || url.startsWith("/?")) return true;
  if (url.startsWith("//")) return false;
  return ALLOWED_ROOT_RELATIVE_PREFIXES.some((prefix) => url.startsWith(prefix));
}

function isExternalHttpUrl(url: string): boolean {
  const lower = url.trim().toLowerCase();
  return lower.startsWith("http://") || lower.startsWith("https://") || lower.startsWith("//");
}

/** Check whether a page's contentType or route indicates HTML that should be linted. */
export function isHtmlPage(input: { contentType?: string; route?: string; mimeType?: string }): boolean {
  const ct = (input.contentType ?? input.mimeType ?? "").toLowerCase();
  if (ct.includes("text/html") || ct.includes("application/xhtml+xml")) return true;
  if (!ct && input.route) {
    const r = input.route.toLowerCase();
    return r.endsWith(".html") || r.endsWith(".htm") || r === "/";
  }
  return false;
}

interface OpenTag {
  name: string;
  line: number;
  column: number;
  foreign: boolean;
}

function buildLineStarts(source: string): number[] {
  const starts = [0];
  for (let i = 0; i < source.length; i++) {
    if (source.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function offsetToLineCol(lineStarts: readonly number[], offset: number): { line: number; column: number } {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (lineStarts[mid]! <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  const lineIdx = Math.max(0, lo - 1);
  return { line: lineIdx + 1, column: offset - lineStarts[lineIdx]! + 1 };
}

/** Lint and validate an HTML page string. */
export function lintPageHtml(html: string): HtmlLintResult {
  const errors: HtmlLintDiagnostic[] = [];
  const warnings: HtmlLintDiagnostic[] = [];

  if (html.trim().length === 0) {
    errors.push({
      rule: "html.empty-document",
      severity: "error",
      message: "HTML page is empty.",
      line: 1,
      column: 1,
      hint: "Add valid HTML markup or override with ignoreHtmlErrors: true / --no-lint.",
    });
    return { valid: false, errors, warnings };
  }

  const lineStarts = buildLineStarts(html);
  const pos = (offset: number) => offsetToLineCol(lineStarts, offset);

  const stack: OpenTag[] = [];
  const seenIds = new Map<string, { line: number; column: number }>();
  let hasDoctype = false;
  let hasHead = false;
  let hasTitle = false;

  const len = html.length;
  let i = 0;

  while (i < len) {
    const lt = html.indexOf("<", i);
    if (lt === -1) break;

    // 1. Comments: <!-- ... -->
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      if (end === -1) {
        const p = pos(lt);
        errors.push({
          rule: "html.unclosed-comment",
          severity: "error",
          message: "Unterminated HTML comment '<!--'.",
          line: p.line,
          column: p.column,
          hint: "Close the comment with '-->'.",
        });
        break;
      }
      i = end + 3;
      continue;
    }

    // 2. CDATA (inside SVG/MathML): <![CDATA[ ... ]]>
    if (html.startsWith("<![CDATA[", lt)) {
      const end = html.indexOf("]]>", lt + 9);
      if (end === -1) {
        const p = pos(lt);
        errors.push({
          rule: "html.unclosed-comment",
          severity: "error",
          message: "Unterminated CDATA section '<![CDATA['.",
          line: p.line,
          column: p.column,
          hint: "Close the CDATA section with ']]>'.",
        });
        break;
      }
      i = end + 3;
      continue;
    }

    // 3. Declarations: <!DOCTYPE ...> or <?xml ...?>
    if (html.startsWith("<!", lt) || html.startsWith("<?", lt)) {
      const gt = html.indexOf(">", lt + 2);
      if (gt === -1) {
        const p = pos(lt);
        errors.push({
          rule: "html.unclosed-tag-open",
          severity: "error",
          message: "Unterminated HTML declaration.",
          line: p.line,
          column: p.column,
        });
        break;
      }
      if (/^<!doctype\b/i.test(html.slice(lt, gt + 1))) hasDoctype = true;
      i = gt + 1;
      continue;
    }

    // 4. Closing tag: </tagName>
    if (html[lt + 1] === "/") {
      const match = /^<\/([A-Za-z][A-Za-z0-9:-]*)\s*>/.exec(html.slice(lt));
      if (!match) {
        const gt = html.indexOf(">", lt + 2);
        const p = pos(lt);
        errors.push({
          rule: "html.unclosed-tag-open",
          severity: "error",
          message: "Malformed or unterminated closing HTML tag.",
          line: p.line,
          column: p.column,
        });
        if (gt === -1) break;
        i = gt + 1;
        continue;
      }
      const closeName = match[1]!.toLowerCase();
      if (VOID_ELEMENTS.has(closeName)) {
        i = lt + match[0].length;
        continue;
      }
      // Search stack for matching open tag, popping optional-close tags along the way
      let foundIdx = -1;
      for (let s = stack.length - 1; s >= 0; s--) {
        if (stack[s]!.name === closeName) {
          foundIdx = s;
          break;
        }
        if (!OPTIONAL_CLOSE_ELEMENTS.has(stack[s]!.name)) {
          break;
        }
      }
      if (foundIdx === -1) {
        const p = pos(lt);
        const top = stack[stack.length - 1];
        errors.push({
          rule: "html.mismatched-closing-tag",
          severity: "error",
          message: top
            ? `Unexpected closing tag '</${closeName}>'; expected '</${top.name}>' (opened at line ${top.line}).`
            : `Stray closing tag '</${closeName}>' with no matching opening tag.`,
          line: p.line,
          column: p.column,
        });
      } else {
        stack.length = foundIdx;
      }
      i = lt + match[0].length;
      continue;
    }

    // 5. Opening tag: <tagName ...>
    const nameMatch = /^<([A-Za-z][A-Za-z0-9:-]*)/.exec(html.slice(lt));
    if (!nameMatch) {
      // Bare '<' in text (e.g. `a < b`), not an HTML tag
      i = lt + 1;
      continue;
    }

    const tagName = nameMatch[1]!.toLowerCase();
    const tagPos = pos(lt);
    let cursor = lt + nameMatch[0].length;
    const attrs = new Map<string, string>();
    const seenAttrNames = new Set<string>();
    let selfClosing = false;
    let closedTag = false;

    // Parse attributes
    while (cursor < len) {
      // Skip whitespace
      while (cursor < len && /\s/.test(html[cursor]!)) cursor += 1;
      if (cursor >= len) break;

      if (html[cursor] === ">") {
        closedTag = true;
        cursor += 1;
        break;
      }
      if (html[cursor] === "/" && html[cursor + 1] === ">") {
        selfClosing = true;
        closedTag = true;
        cursor += 2;
        break;
      }

      // Attribute name
      const attrStart = cursor;
      while (cursor < len && !/[\s=/>"'<]/.test(html[cursor]!)) cursor += 1;
      if (cursor === attrStart) {
        // Unexpected character inside tag; advance to avoid infinite loop
        cursor += 1;
        continue;
      }
      const attrName = html.slice(attrStart, cursor).toLowerCase();
      if (seenAttrNames.has(attrName)) {
        const ap = pos(attrStart);
        errors.push({
          rule: "html.duplicate-attribute",
          severity: "error",
          message: `Duplicate attribute '${attrName}' on <${tagName}>.`,
          line: ap.line,
          column: ap.column,
        });
      }
      seenAttrNames.add(attrName);

      while (cursor < len && /\s/.test(html[cursor]!)) cursor += 1;
      let attrValue = "";
      if (html[cursor] === "=") {
        cursor += 1;
        while (cursor < len && /\s/.test(html[cursor]!)) cursor += 1;
        const quote = html[cursor];
        if (quote === '"' || quote === "'") {
          const valStart = cursor + 1;
          const endQuote = html.indexOf(quote, valStart);
          if (endQuote === -1) {
            const ap = pos(cursor);
            errors.push({
              rule: "html.unclosed-attribute-quote",
              severity: "error",
              message: `Unterminated ${quote} quote for attribute '${attrName}' on <${tagName}>.`,
              line: ap.line,
              column: ap.column,
            });
            cursor = len;
            break;
          }
          attrValue = html.slice(valStart, endQuote);
          cursor = endQuote + 1;
        } else {
          const valStart = cursor;
          while (cursor < len && !/[\s>]/.test(html[cursor]!)) cursor += 1;
          attrValue = html.slice(valStart, cursor);
        }
      }
      attrs.set(attrName, attrValue);
    }

    if (!closedTag) {
      errors.push({
        rule: "html.unclosed-tag-open",
        severity: "error",
        message: `Unterminated opening tag '<${tagName}'.`,
        line: tagPos.line,
        column: tagPos.column,
      });
      break;
    }

    // Track document metadata & duplicate IDs
    if (tagName === "head") hasHead = true;
    if (tagName === "title") hasTitle = true;
    const idAttr = attrs.get("id");
    if (idAttr && idAttr.trim()) {
      const prev = seenIds.get(idAttr);
      if (prev) {
        warnings.push({
          rule: "html.duplicate-id",
          severity: "warning",
          message: `Duplicate id="${idAttr}" (first seen at line ${prev.line}).`,
          line: tagPos.line,
          column: tagPos.column,
        });
      } else {
        seenIds.set(idAttr, tagPos);
      }
    }

    // Flamingo sandbox CSP & path checks
    if (tagName === "script") {
      const src = attrs.get("src")?.trim();
      if (src) {
        if (isExternalHttpUrl(src)) {
          errors.push({
            rule: "html.external-script-blocked",
            severity: "error",
            message: `External <script src="${src}"> is blocked by Flamingo's sandbox CSP (script-src 'self').`,
            line: tagPos.line,
            column: tagPos.column,
            hint: "Import npm packages via '/npm/<pkg>@<version>/+esm' or bundle the script as a local page file (e.g. './app.js').",
          });
        } else if (src.startsWith("/") && !isAllowedRootRelative(src)) {
          errors.push({
            rule: "html.sandbox-root-relative-asset",
            severity: "error",
            message: `Root-relative <script src="${src}"> will 404 inside Flamingo's sandbox.`,
            line: tagPos.line,
            column: tagPos.column,
            hint: `Use a relative path like '.${src}' instead (only '/__flamingo/*', '/npm/*', and '/fonts/*' are root-relative).`,
          });
        }
      }
    } else if (tagName === "link") {
      const rel = (attrs.get("rel") ?? "").toLowerCase().split(/\s+/);
      const href = attrs.get("href")?.trim();
      if (href && rel.includes("stylesheet")) {
        if (isExternalHttpUrl(href)) {
          errors.push({
            rule: "html.external-stylesheet-blocked",
            severity: "error",
            message: `External stylesheet <link href="${href}"> is blocked by Flamingo's sandbox CSP (style-src 'self').`,
            line: tagPos.line,
            column: tagPos.column,
            hint: "Use Flamingo's Google Fonts proxy '/fonts/css2?family=...' or bundle the CSS as a local page file (e.g. './styles.css').",
          });
        } else if (href.startsWith("/") && !isAllowedRootRelative(href)) {
          errors.push({
            rule: "html.sandbox-root-relative-asset",
            severity: "error",
            message: `Root-relative stylesheet <link href="${href}"> will 404 inside Flamingo's sandbox.`,
            line: tagPos.line,
            column: tagPos.column,
            hint: `Use a relative path like '.${href}' instead (only '/fonts/*' and '/npm/*' are root-relative).`,
          });
        }
      }
    }

    // Auto-close implicit HTML5 siblings (e.g. `<p>a<p>b`, `<li>a<li>b`)
    if (tagName === "p" && stack[stack.length - 1]?.name === "p") stack.pop();
    if (tagName === "li" && stack[stack.length - 1]?.name === "li") stack.pop();
    if ((tagName === "dt" || tagName === "dd") && (stack[stack.length - 1]?.name === "dt" || stack[stack.length - 1]?.name === "dd")) {
      stack.pop();
    }
    if (tagName === "option" && stack[stack.length - 1]?.name === "option") stack.pop();
    if (tagName === "tr" && stack[stack.length - 1]?.name === "tr") stack.pop();
    if ((tagName === "td" || tagName === "th") && (stack[stack.length - 1]?.name === "td" || stack[stack.length - 1]?.name === "th")) {
      stack.pop();
    }

    const inForeign = stack.some((t) => t.foreign);

    // Handle raw-text elements (<script>, <style>, <textarea>, <title>)
    if (!selfClosing && !inForeign && RAW_TEXT_ELEMENTS.has(tagName)) {
      const closeRe = new RegExp(`</${tagName}\\s*>`, "i");
      const rest = html.slice(cursor);
      const closeMatch = closeRe.exec(rest);
      if (!closeMatch) {
        errors.push({
          rule: "html.unclosed-raw-tag",
          severity: "error",
          message: `Unclosed <${tagName}> element (opened at line ${tagPos.line}).`,
          line: tagPos.line,
          column: tagPos.column,
          hint: `Add the missing '</${tagName}>' closing tag.`,
        });
        break;
      }
      i = cursor + closeMatch.index + closeMatch[0].length;
      continue;
    }

    // Push non-void, non-self-closing elements onto stack
    if (!VOID_ELEMENTS.has(tagName) && !(selfClosing && (inForeign || FOREIGN_CONTAINERS.has(tagName)))) {
      // Allow self-closing `<div />`? In HTML5 non-foreign elements ignore `/` and stay open,
      // except we only push when not void; foreign tags (svg/math children) honor `/>`.
      if (!selfClosing || !inForeign) {
        // If someone wrote `<div />` outside SVG, warn/treat as unclosed only if non-selfClosing;
        // actually in HTML5 `<svg ... />` is valid self-closing.
        if (!(selfClosing && FOREIGN_CONTAINERS.has(tagName))) {
          stack.push({
            name: tagName,
            line: tagPos.line,
            column: tagPos.column,
            foreign: inForeign || FOREIGN_CONTAINERS.has(tagName),
          });
        }
      }
    }

    i = cursor;
  }

  // Check for unclosed non-optional elements remaining on stack
  for (let s = stack.length - 1; s >= 0; s--) {
    const open = stack[s]!;
    if (OPTIONAL_CLOSE_ELEMENTS.has(open.name)) continue;
    errors.push({
      rule: "html.unclosed-element",
      severity: "error",
      message: `Unclosed <${open.name}> element (opened at line ${open.line}, column ${open.column}).`,
      line: open.line,
      column: open.column,
      hint: `Add the missing '</${open.name}>' closing tag.`,
    });
  }

  if (!hasDoctype && /<html\b/i.test(html)) {
    warnings.push({
      rule: "html.missing-doctype",
      severity: "warning",
      message: "Missing <!doctype html> declaration.",
      line: 1,
      column: 1,
    });
  }
  if (hasHead && !hasTitle) {
    warnings.push({
      rule: "html.missing-title",
      severity: "warning",
      message: "<head> is missing a <title> element.",
      line: 1,
      column: 1,
    });
  }

  return { valid: errors.length === 0, errors, warnings };
}

/** Format lint diagnostics into a compact human-readable summary. */
export function formatHtmlLintSummary(diagnostics: readonly HtmlLintDiagnostic[], routeOrPath?: string): string {
  const prefix = routeOrPath ? `${routeOrPath}: ` : "";
  const shown = diagnostics.slice(0, 5).map((d) => `${prefix}line ${d.line}:${d.column} [${d.rule}] ${d.message}`);
  if (diagnostics.length > 5) {
    shown.push(`...and ${diagnostics.length - 5} more HTML lint error(s).`);
  }
  return shown.join("\n");
}
