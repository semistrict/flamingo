import {
  FlamingoError,
  type AssetTextEdit,
  type AssetTextMatch,
} from "@flamingo/protocol";

export const MAX_EDITABLE_ASSET_BYTES = 10 * 1024 * 1024; // 10 MiB

const EDITABLE_EXACT_MIMES = new Set([
  "application/javascript",
  "application/ecmascript",
  "application/x-javascript",
  "application/typescript",
  "application/json",
  "application/ld+json",
  "application/xml",
  "application/xhtml+xml",
  "application/sql",
  "application/yaml",
  "application/x-yaml",
  "application/toml",
  "image/svg+xml",
]);

export function isEditableTextMime(mimeType: string): boolean {
  const base = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (base.startsWith("text/")) return true;
  if (EDITABLE_EXACT_MIMES.has(base)) return true;
  if (base.endsWith("+json") || base.endsWith("+xml")) return true;
  return false;
}

/**
 * Resolves `{ $asset: "ast_..." }` at a dot-separated field path inside a record's data object.
 */
export function getAssetIdAtField(data: Record<string, unknown>, fieldPath: string): string | null {
  const parts = fieldPath.split(".").filter(Boolean);
  let cur: unknown = data;
  for (const part of parts) {
    if (!cur || typeof cur !== "object") return null;
    cur = (cur as Record<string, unknown>)[part];
  }
  if (cur && typeof cur === "object" && typeof (cur as Record<string, unknown>).$asset === "string") {
    return (cur as { $asset: string }).$asset;
  }
  return null;
}

/**
 * Returns a shallow-cloned patch object updating `{ $asset: newAssetId }` at `fieldPath`
 * (preserving sibling fields in nested objects).
 */
export function buildAssetFieldUpdatePatch(
  data: Record<string, unknown>,
  fieldPath: string,
  newAssetId: string,
): Record<string, unknown> {
  const parts = fieldPath.split(".").filter(Boolean);
  if (parts.length === 0) {
    throw new FlamingoError("INVALID_QUERY", "Asset field path cannot be empty.");
  }
  if (parts.length === 1) {
    return { [parts[0]!]: { $asset: newAssetId } };
  }
  const topKey = parts[0]!;
  const clone = structuredClone(
    data[topKey] && typeof data[topKey] === "object" ? data[topKey] : {},
  ) as Record<string, unknown>;
  let cur: Record<string, unknown> = clone;
  for (let i = 1; i < parts.length - 1; i++) {
    const k = parts[i]!;
    if (!cur[k] || typeof cur[k] !== "object") {
      cur[k] = {};
    }
    cur = cur[k] as Record<string, unknown>;
  }
  cur[parts[parts.length - 1]!] = { $asset: newAssetId };
  return { [topKey]: clone };
}

/**
 * Applies one or more find/replace edits atomically against `source`.
 * Every `target` is located in the original text before any splice occurs; if any edit
 * fails (not found, ambiguous when `replaceAll` is false, or overlapping spans), throws
 * `FlamingoError("INVALID_QUERY")` with exact diagnostics and applies zero changes.
 */
export function applyAssetTextEdits(
  source: string,
  edits: AssetTextEdit[],
): { content: string; replacements: number } {
  if (edits.length === 0) {
    throw new FlamingoError("INVALID_QUERY", "At least one edit is required.");
  }

  interface Span {
    start: number;
    end: number;
    replacement: string;
    editIndex: number;
  }

  const spans: Span[] = [];
  const errors: string[] = [];

  for (let idx = 0; idx < edits.length; idx++) {
    const edit = edits[idx]!;
    if (!edit.target) {
      errors.push(`Edit #${idx + 1}: target cannot be empty.`);
      continue;
    }

    const hits: number[] = [];
    let pos = 0;
    while (pos <= source.length) {
      const found = source.indexOf(edit.target, pos);
      if (found === -1) break;
      hits.push(found);
      pos = found + edit.target.length;
    }

    if (hits.length === 0) {
      errors.push(`Edit #${idx + 1}: target string not found in asset.`);
      continue;
    }

    if (hits.length > 1 && !edit.replaceAll) {
      errors.push(
        `Edit #${idx + 1}: target matched ${hits.length} occurrences. Pass replaceAll: true or include more surrounding context to match uniquely.`,
      );
      continue;
    }

    for (const start of hits) {
      spans.push({
        start,
        end: start + edit.target.length,
        replacement: edit.replacement,
        editIndex: idx,
      });
    }
  }

  if (errors.length > 0) {
    throw new FlamingoError("INVALID_QUERY", errors.join(" "), {
      details: { errors },
      hint: "Use assets_read to inspect the exact text before calling assets_write({ action: 'edit', ... }).",
    });
  }

  // Sort ascending to verify zero overlapping spans
  spans.sort((a, b) => a.start - b.start || a.end - b.end);
  for (let i = 1; i < spans.length; i++) {
    const prev = spans[i - 1]!;
    const cur = spans[i]!;
    if (cur.start < prev.end) {
      throw new FlamingoError(
        "INVALID_QUERY",
        `Edit #${prev.editIndex + 1} and Edit #${cur.editIndex + 1} overlap in the asset text.`,
        { hint: "Combine overlapping edits into a single target/replacement pair." },
      );
    }
  }

  // Apply splices from end to start
  let result = source;
  for (let i = spans.length - 1; i >= 0; i--) {
    const sp = spans[i]!;
    result = result.slice(0, sp.start) + sp.replacement + result.slice(sp.end);
  }

  return { content: result, replacements: spans.length };
}

/**
 * Reads a bounded line range and/or substring search matches from a text asset.
 */
export function readAssetTextSlice(
  source: string,
  opts?: {
    startLine?: number;
    endLine?: number;
    query?: string;
    caseSensitive?: boolean;
    maxLines?: number;
    maxBytes?: number;
  },
): {
  totalLines: number;
  startLine: number;
  endLine: number;
  truncated: boolean;
  content: string;
  matches?: AssetTextMatch[];
} {
  const lines = source.split("\n");
  const totalLines = lines.length;
  const maxLines = opts?.maxLines ?? 200;
  const maxBytes = opts?.maxBytes ?? 48_000;

  let matches: AssetTextMatch[] | undefined;
  if (opts?.query) {
    const needle = opts.caseSensitive ? opts.query : opts.query.toLowerCase();
    matches = [];
    for (let i = 0; i < lines.length && matches.length < 50; i++) {
      const lineText = lines[i]!;
      const haystack = opts.caseSensitive ? lineText : lineText.toLowerCase();
      const col = haystack.indexOf(needle);
      if (col !== -1) {
        const snippetStart = Math.max(0, col - 60);
        const snippetEnd = Math.min(lineText.length, col + opts.query.length + 100);
        matches.push({
          line: i + 1,
          column: col + 1,
          snippet: lineText.slice(snippetStart, snippetEnd),
        });
      }
    }
  }

  const reqStart = Math.max(1, Math.min(opts?.startLine ?? 1, totalLines));
  const reqEnd = Math.max(
    reqStart,
    Math.min(opts?.endLine ?? Math.min(totalLines, reqStart + maxLines - 1), totalLines),
  );

  let endLine = reqStart - 1;
  const outLines: string[] = [];
  let bytes = 0;
  let truncated = false;

  for (let lineNo = reqStart; lineNo <= reqEnd; lineNo++) {
    const lineText = lines[lineNo - 1] ?? "";
    const lineBytes = lineText.length + 1;
    if (outLines.length >= maxLines || (outLines.length > 0 && bytes + lineBytes > maxBytes)) {
      truncated = true;
      break;
    }
    if (lineText.length > maxBytes) {
      outLines.push(lineText.slice(0, maxBytes));
      endLine = lineNo;
      truncated = true;
      break;
    }
    outLines.push(lineText);
    bytes += lineBytes;
    endLine = lineNo;
  }

  if (endLine < totalLines && opts?.endLine === undefined) {
    truncated = true;
  }

  return {
    totalLines,
    startLine: reqStart,
    endLine: Math.max(reqStart, endLine),
    truncated,
    content: outLines.join("\n"),
    ...(matches ? { matches } : {}),
  };
}

/**
 * Where a file is stored: under a customer key derived from data key `keyId`, whose id the name
 * carries, so re-encrypting a file under another key writes a new object beside the old one.
 * (Objects stored before every database encrypted its data are named without a key id; they are
 * read by their stored name, never by one built here.)
 */
export function buildAssetObjectKey(orgId: string, databaseId: string, assetId: string, keyId: string): string {
  return `orgs/${orgId}/dbs/${databaseId}/assets/${assetId}.${keyId}`;
}

/** Web Crypto SHA-256 hex digest (Workers + Node compatible). */
export async function sha256Hex(data: Uint8Array | string): Promise<string> {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest("SHA-256", copy);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** Constant-time string comparison via SHA-256 digest folding (Workers-safe, avoids timing leaks). */
export async function timingSafeEqualStrings(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [da, db] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  const ba = new Uint8Array(da);
  const bb = new Uint8Array(db);
  let diff = 0;
  for (let i = 0; i < ba.length; i++) {
    diff |= ba[i]! ^ bb[i]!;
  }
  return diff === 0;
}
