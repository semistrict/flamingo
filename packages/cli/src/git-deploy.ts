import {
  buildGitTreeFromFiles,
  buildPackfile,
  concatBytes,
  createGitCommit,
  encodePktLine,
  FLUSH_PKT,
  ZERO_OID,
} from "@flamingo/core/git";
import { FlamingoError, type PageThemeMode } from "@flamingo/protocol";
import { collectSiteFiles } from "./pages/collect.ts";

export interface PushSiteToGitDeployOptions {
  gitUrl: string;
  token: string;
  dir: string;
  ref?: string;
  oldOid?: string;
  ignore?: readonly string[];
  manifest?: {
    sourceCommit?: string;
    spa?: boolean;
    hideChrome?: boolean;
    comments?: boolean;
    theme?: PageThemeMode;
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
  if (options.manifest?.spa !== undefined) manifestObj.spa = options.manifest.spa;
  if (options.manifest?.hideChrome !== undefined) manifestObj.hideChrome = options.manifest.hideChrome;
  if (options.manifest?.comments !== undefined) manifestObj.comments = options.manifest.comments;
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

export interface PushConfigToGitMainOptions {
  gitUrl: string;
  token: string;
  files: ReadonlyMap<string, Uint8Array | string>;
  ref?: string;
  oldOid?: string;
  message?: string;
  fetch?: typeof globalThis.fetch;
}

/**
 * Push declarative database configuration files (`flamingo.rules`, `flamingo.jsonc`, `apis/*`,
 * `bindings/*`) to `refs/heads/main` via Git Smart HTTP `git-receive-pack`.
 */
export async function pushConfigFilesToGitMain(
  options: PushConfigToGitMainOptions,
): Promise<{ ref: string; commitOid: string; treeOid: string; filesCount: number }> {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const refName = options.ref ?? "refs/heads/main";
  const oldOid = options.oldOid ?? (await fetchCurrentRefOid(options.gitUrl, options.token, refName, fetchImpl));
  const { rootTreeOid, objects } = buildGitTreeFromFiles(options.files);
  const commit = createGitCommit({
    tree: rootTreeOid,
    parents: oldOid !== ZERO_OID ? [oldOid] : [],
    message: options.message ?? "Sync database configuration",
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
      `Failed to push config to ${refName} (HTTP ${res.status}): ${errText}`,
    );
  }
  const replyText = await res.text();
  if (!replyText.includes("unpack ok") || !replyText.includes(`ok ${refName}`)) {
    throw new FlamingoError("INVALID_QUERY", `Git config push to ${refName} was rejected: ${replyText}`);
  }

  return {
    ref: refName,
    commitOid: commit.oid,
    treeOid: rootTreeOid,
    filesCount: options.files.size,
  };
}
