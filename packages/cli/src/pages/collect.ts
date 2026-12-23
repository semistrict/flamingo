import { readdir, readFile } from "node:fs/promises";
import { join, posix, relative, sep } from "node:path";
import { sha256Hex } from "@flamingo/core";
import {
  FlamingoError,
  MAX_QUERY_LIMIT,
  type QueryResponse,
  type RecordEnvelope,
} from "@flamingo/protocol";

const LEGACY_PAGES_COLLECTION = "flamingo:pages";
import { inferMime } from "../assets.ts";
import type { FlamingoConnection } from "../connection.ts";

export interface CollectedSiteFile {
  route: string;
  absPath: string;
  bytes: Uint8Array<ArrayBuffer>;
  contentType: string;
  isText: boolean;
}

export const DEFAULT_IGNORES = new Set(["node_modules", "Thumbs.db", ".DS_Store"]);
const DEFAULT_IGNORES_LOWER = new Set([...DEFAULT_IGNORES].map((name) => name.toLowerCase()));

const WINDOWS_SHORT_NAME_RE = /~[0-9]+(?:\.|$)/;
const WINDOWS_DEVICE_NAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;

/**
 * True when a single local path segment is unsafe in a synced site directory:
 * empty segments, dotfiles (`.` / `..` / `.git` / `.envrc` / `.vscode` / `.npmrc` / `.DS_Store`),
 * trailing dots/spaces (stripped by Windows), Windows 8.3 short names (`NODE_M~1`) & device names
 * (`CON`, `NUL`, `COM1`...), default-ignored entries (`node_modules`, `Thumbs.db` — case-insensitive),
 * or segments containing path separators, NUL bytes, or colons (Windows ADS / drive letters).
 */
export function isUnsafeLocalPageSegment(segment: string): boolean {
  if (!segment) return true;
  if (segment.startsWith(".") || /[. ]$/.test(segment)) return true;
  const trimmed = segment.replace(/[. ]+$/, "");
  if (!trimmed || DEFAULT_IGNORES_LOWER.has(trimmed.toLowerCase())) return true;
  if (WINDOWS_SHORT_NAME_RE.test(trimmed) || WINDOWS_DEVICE_NAME_RE.test(trimmed)) return true;
  if (segment.includes("\0") || segment.includes("\\") || segment.includes("/") || segment.includes(":")) {
    return true;
  }
  return false;
}

function isIgnoredName(name: string, relPosix: string, extraIgnores: readonly string[]): boolean {
  if (name.startsWith(".") || DEFAULT_IGNORES_LOWER.has(name.toLowerCase())) return true;
  for (const pattern of extraIgnores) {
    if (!pattern) continue;
    if (name === pattern || relPosix === pattern || relPosix.startsWith(`${pattern}/`)) return true;
    if (pattern.startsWith("*.") && name.endsWith(pattern.slice(1))) return true;
  }
  return false;
}

/** Recursively collect static files under `rootDir` (skipping dotfiles, `node_modules`, and optional ignore patterns). */
export async function collectSiteFiles(
  rootDir: string,
  ignore: readonly string[] = [],
): Promise<CollectedSiteFile[]> {
  const results: CollectedSiteFile[] = [];

  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      const rel = relative(rootDir, fullPath).split(sep).join(posix.sep);
      if (isIgnoredName(entry.name, rel, ignore)) continue;
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile()) {
        const mime = inferMime(entry.name);
        results.push({
          route: `/${rel}`,
          absPath: fullPath,
          bytes: new Uint8Array(await readFile(fullPath)),
          contentType: mime.type,
          isText: mime.text,
        });
      }
    }
  };

  await walk(rootDir);
  return results;
}

/** The deterministic page ID of a route, so repeated pushes update pages in place. */
export async function pageIdForRoute(route: string): Promise<string> {
  return `pg_${(await sha256Hex(route)).slice(0, 20)}`;
}

/**
 * File-equivalent route key matching how `pages pull` maps routes to disk:
 * `"/"` and `"/index.html"` -> `"/index.html"`; `"/docs/"` and `"/docs/index.html"` -> `"/docs/index.html"`.
 */
export function canonicalPageRouteKey(route: string): string {
  const collapsed = `/${route.replace(/^\/+/, "").replace(/\/+/g, "/")}`;
  if (collapsed === "/") return "/index.html";
  if (collapsed.endsWith("/")) return `${collapsed}index.html`;
  return collapsed;
}

/** Pick the active serving record when reconciling duplicate remote records under `--prune`. */
function pickActivePageRecord(
  matches: readonly RecordEnvelope[],
  fileRoute: string,
  defaultId: string,
): RecordEnvelope {
  // resolveSitePage strips trailing slashes. Only the root "/" precedes its index file.
  const priority = (record: RecordEnvelope) =>
    record.data.route === "/" ? 0 : record.data.route === fileRoute ? 1 : 2;
  return [...matches].sort((a, b) => {
    const rank = priority(a) - priority(b);
    if (rank !== 0) return rank;
    const aDef = a.id === defaultId ? 0 : 1;
    const bDef = b.id === defaultId ? 0 : 1;
    if (aDef !== bDef) return aDef - bDef;
    return a.id.localeCompare(b.id);
  })[0]!;
}

export function selectRouteMatch(
  routeMatches: readonly RecordEnvelope[],
  displayRoute: string,
  matchRoute: string,
  defaultId: string,
  prune: boolean | undefined,
): RecordEnvelope | undefined {
  if (routeMatches.length > 1 && !prune) {
    const conflictList = routeMatches
      .map((r) => `'${String(r.data?.route)}' (${r.id})`)
      .join(", ");
    throw new FlamingoError(
      "INVALID_QUERY",
      `Cannot push '${displayRoute}': multiple existing flamingo:pages records match this route: ${conflictList}.`,
      {
        details: {
          route: displayRoute,
          conflicts: routeMatches.map((r) => ({ id: r.id, route: r.data?.route })),
        },
        hint: "Delete the duplicate page record(s) (e.g. 'npx @semistrict/flamingo records delete flamingo:pages/<id>') or re-run 'pages push' with '--prune' to keep the active route and remove duplicates.",
      },
    );
  }
  return routeMatches.length > 1
    ? pickActivePageRecord(routeMatches, matchRoute, defaultId)
    : routeMatches[0];
}

export async function listPageRecords(
  connection: FlamingoConnection,
  databaseId: string,
): Promise<RecordEnvelope[]> {
  const records: RecordEnvelope[] = [];
  let cursor: string | null = null;
  do {
    const page: QueryResponse = await connection.call("records_query", {
      databaseId,
      collection: LEGACY_PAGES_COLLECTION,
      limit: MAX_QUERY_LIMIT,
      cursor,
    });
    records.push(...page.records);
    cursor = page.nextCursor;
  } while (cursor);
  return records;
}
