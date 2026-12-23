import { readdir, readFile } from "node:fs/promises";
import { join, posix, relative, sep } from "node:path";
import {
  buildGitTreeFromFiles,
  buildPackfile,
  concatBytes,
  createGitCommit,
  encodePktLine,
  FLUSH_PKT,
  gitBlobTooLargeMessage,
  MAX_GIT_BLOB_BYTES,
  ZERO_OID,
} from "@flamingo/core/git";
import { FlamingoError, type SiteThemeMode } from "@flamingo/protocol";
import { inferMime } from "./assets.ts";

export interface CollectedSiteFile {
  route: string;
  absPath: string;
  bytes: Uint8Array<ArrayBuffer>;
  contentType: string;
  isText: boolean;
}

const DEFAULT_IGNORES_LOWER = new Set(["node_modules", "thumbs.db", ".ds_store"]);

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
        const bytes = new Uint8Array(await readFile(fullPath));
        if (bytes.byteLength > MAX_GIT_BLOB_BYTES) {
          throw new FlamingoError("INVALID_QUERY", gitBlobTooLargeMessage(bytes.byteLength, MAX_GIT_BLOB_BYTES, rel), {
            details: { path: rel, sizeBytes: bytes.byteLength, maxBlobBytes: MAX_GIT_BLOB_BYTES },
            hint: "Upload large media/binaries with `npx @semistrict/flamingo assets put` (or `assets_write` / `Asset.fromFile()`) and attach `{ \"$asset\": \"ast_...\" }` to a record, then render the expanded `url` in `<video>`, `<audio>`, or `<img>`.",
          });
        }
        const mime = inferMime(entry.name);
        results.push({
          route: `/${rel}`,
          absPath: fullPath,
          bytes,
          contentType: mime.type,
          isText: mime.text,
        });
      }
    }
  };

  await walk(rootDir);
  return results;
}

export interface PushSiteToGitDeployOptions {
  gitUrl: string;
  token: string;
  dir: string;
  ref?: string;
  oldOid?: string;
  force?: boolean;
  ignore?: readonly string[];
  manifest?: {
    sourceCommit?: string;
    force?: boolean;
    spa?: boolean;
    hideChrome?: boolean;
    comments?: boolean;
    presence?: boolean;
    theme?: SiteThemeMode;
    cacheControl?: string;
  };
  message?: string;
  fetch?: typeof globalThis.fetch;
}

export interface PushSiteToGitDeployResult {
  ref: string;
  commitOid: string;
  treeOid: string;
  filesCount: number;
  routes: string[];
}

async function fetchCurrentRefOid(
  gitUrl: string,
  token: string,
  refName: string,
  fetchImpl: typeof globalThis.fetch,
): Promise<string> {
  const res = await fetchImpl(`${gitUrl}/info/refs?service=git-receive-pack`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    throw new FlamingoError("INTERNAL_ERROR", `Failed to inspect Git refs at ${gitUrl} (HTTP ${res.status}).`);
  }
  const text = await res.text();
  const re = new RegExp(`([0-9a-f]{40}) ${refName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\0|\\r?\\n|$)`);
  const match = re.exec(text);
  return match?.[1] ?? ZERO_OID;
}

/**
 * Package a local static site directory (e.g. `dist/` or `pages/`) into a Git commit and push it
 * directly to `refs/flamingo/deploy` via the database's Git Smart HTTP `git-receive-pack` endpoint.
 */
export async function pushSiteDirectoryToGitDeploy(
  options: PushSiteToGitDeployOptions,
): Promise<PushSiteToGitDeployResult> {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const refName = options.ref ?? "refs/flamingo/deploy";
  const collected = await collectSiteFiles(options.dir, options.ignore ?? []);

  const fileMap = new Map<string, Uint8Array | string>();
  for (const file of collected) {
    const rel = file.route.replace(/^\/+/, "");
    if (!rel) continue;
    fileMap.set(rel, file.bytes);
  }

  const manifestObj: Record<string, unknown> = {};
  if (options.manifest?.sourceCommit) manifestObj.sourceCommit = options.manifest.sourceCommit;
  if (options.force === true || options.manifest?.force === true) manifestObj.force = true;
  if (options.manifest?.spa !== undefined) manifestObj.spa = options.manifest.spa;
  if (options.manifest?.hideChrome !== undefined) manifestObj.hideChrome = options.manifest.hideChrome;
  if (options.manifest?.comments !== undefined) manifestObj.comments = options.manifest.comments;
  if (options.manifest?.presence !== undefined) manifestObj.presence = options.manifest.presence;
  if (options.manifest?.theme !== undefined) manifestObj.theme = options.manifest.theme;
  if (options.manifest?.cacheControl !== undefined) manifestObj.cacheControl = options.manifest.cacheControl;
  if (Object.keys(manifestObj).length > 0) {
    fileMap.set(".flamingo-deploy.json", JSON.stringify(manifestObj, null, 2));
  }

  const oldOid = options.oldOid ?? (await fetchCurrentRefOid(options.gitUrl, options.token, refName, fetchImpl));
  const { rootTreeOid, objects } = buildGitTreeFromFiles(fileMap);
  const commit = createGitCommit({
    tree: rootTreeOid,
    parents: oldOid !== ZERO_OID ? [oldOid] : [],
    message: options.message ?? "Deploy hosted site",
  });

  const pack = buildPackfile([...objects, commit]);
  const commandPkt = encodePktLine(`${oldOid} ${commit.oid} ${refName}\0report-status\n`);
  const body = concatBytes([commandPkt, FLUSH_PKT, pack]);

  const res = await fetchImpl(`${options.gitUrl}/git-receive-pack`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${options.token}`,
      "Content-Type": "application/x-git-receive-pack-request",
    },
    body: body as BodyInit,
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new FlamingoError(
      "INTERNAL_ERROR",
      `Failed to push site deploy tree to ${refName} (HTTP ${res.status}): ${errText}`,
    );
  }
  const replyText = await res.text();
  if (!replyText.includes("unpack ok") || !replyText.includes(`ok ${refName}`)) {
    const lower = replyText.toLowerCase();
    if (lower.includes("not an ancestor") || lower.includes("stale ref") || lower.includes("non-fast-forward")) {
      throw new FlamingoError("VERSION_CONFLICT", `Git deploy push to ${refName} was rejected: ${replyText}`, {
        hint: "Pull and rebase onto the latest commits (`git pull --rebase`), then re-run `npx @semistrict/flamingo deploy`. Pass --force to override intentionally.",
      });
    }
    throw new FlamingoError("INTERNAL_ERROR", `Git deploy push to ${refName} was rejected: ${replyText}`);
  }

  return {
    ref: refName,
    commitOid: commit.oid,
    treeOid: rootTreeOid,
    filesCount: collected.length,
    routes: collected.map((f) => f.route),
  };
}
