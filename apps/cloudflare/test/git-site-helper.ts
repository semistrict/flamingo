import {
  buildGitTreeFromFiles,
  buildPackfile,
  concatBytes,
  createGitCommit,
  encodePktLine,
  FLUSH_PKT,
  ZERO_OID,
} from "@flamingo/core/git";
import type { AuthContext, PageThemeMode } from "@flamingo/protocol";
import type { DatabaseDO } from "../src/dos/database-do.ts";
import { DEPLOY_MANIFEST_FILE, DEPLOY_REF, type GitDeployManifest } from "../src/dos/git-site-serving.ts";

export type TestSiteFiles = Record<string, string | Uint8Array> | Map<string, string | Uint8Array>;

export interface DeployTestSiteOptions {
  ref?: string;
  manifest?: GitDeployManifest & {
    spa?: boolean;
    hideChrome?: boolean;
    comments?: boolean;
    theme?: PageThemeMode;
    cacheControl?: string;
    redirects?: Record<string, string>;
  };
  message?: string;
}

function normalizeFileMap(files: TestSiteFiles, manifest?: GitDeployManifest): Map<string, string | Uint8Array> {
  const map = new Map<string, string | Uint8Array>();
  const entries = files instanceof Map ? [...files.entries()] : Object.entries(files);
  for (const [rawKey, body] of entries) {
    const clean = rawKey.replace(/^\/+/, "");
    const path = clean === "" ? "index.html" : clean;
    map.set(path, body);
  }
  if (manifest && Object.keys(manifest).length > 0 && !map.has(DEPLOY_MANIFEST_FILE)) {
    map.set(DEPLOY_MANIFEST_FILE, JSON.stringify(manifest, null, 2));
  }
  return map;
}

function parseRefOid(infoRefsBody: string, refName: string): string {
  const escaped = refName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`([0-9a-f]{40}) ${escaped}(?:\\0|\\r?\\n|$)`).exec(infoRefsBody);
  return match?.[1] ?? ZERO_OID;
}

function buildReceivePackPayload(
  files: TestSiteFiles,
  oldOid: string,
  refName: string,
  options?: DeployTestSiteOptions,
): { commitOid: string; treeOid: string; body: Uint8Array } {
  const fileMap = normalizeFileMap(files, options?.manifest);
  const { rootTreeOid, objects } = buildGitTreeFromFiles(fileMap);
  const commit = createGitCommit({
    tree: rootTreeOid,
    parents: oldOid !== ZERO_OID ? [oldOid] : [],
    message: options?.message ?? "Deploy test site",
    timestampSec: Math.floor(Date.now() / 1000),
  });
  const pack = buildPackfile([...objects, commit]);
  const body = concatBytes([
    encodePktLine(`${oldOid} ${commit.oid} ${refName}\0report-status\n`),
    FLUSH_PKT,
    pack,
  ]);
  return { commitOid: commit.oid, treeOid: rootTreeOid, body };
}

/**
 * Push a static site tree directly to a database's Git repository (`refs/flamingo/deploy` by default)
 * over HTTP (`SELF.fetch`), replacing legacy `flamingo:pages` writes in integration tests.
 */
export async function deployTestSiteHttp(
  fetchFn: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
  params: {
    origin?: string;
    orgId: string;
    databaseId: string;
    headers: Record<string, string>;
    files: TestSiteFiles;
  } & DeployTestSiteOptions,
): Promise<{ commitOid: string; treeOid: string; ref: string }> {
  const origin = params.origin ?? "https://flamingo.test";
  const refName = params.ref ?? DEPLOY_REF;
  const baseUrl = `${origin}/v1/orgs/${encodeURIComponent(params.orgId)}/dbs/${encodeURIComponent(params.databaseId)}/git`;

  const infoRes = await fetchFn(`${baseUrl}/info/refs?service=git-receive-pack`, {
    headers: params.headers,
  });
  if (!infoRes.ok) {
    throw new Error(`git info/refs failed (${infoRes.status}): ${await infoRes.text()}`);
  }
  const infoText = new TextDecoder().decode(new Uint8Array(await infoRes.arrayBuffer()));
  const oldOid = parseRefOid(infoText, refName);
  const { commitOid, treeOid, body } = buildReceivePackPayload(params.files, oldOid, refName, params);

  const pushRes = await fetchFn(`${baseUrl}/git-receive-pack`, {
    method: "POST",
    headers: {
      ...params.headers,
      "Content-Type": "application/x-git-receive-pack-request",
    },
    body: new Uint8Array(body),
  });
  const replyText = new TextDecoder().decode(new Uint8Array(await pushRes.arrayBuffer()));
  if (!pushRes.ok || !replyText.includes("unpack ok") || replyText.includes("ng ")) {
    throw new Error(`git-receive-pack failed (${pushRes.status}): ${replyText}`);
  }
  return { commitOid, treeOid, ref: refName };
}

/**
 * Push a static site tree directly to a `DatabaseDO` stub (for DO-level unit/integration tests).
 */
export async function deployTestSiteDo(
  dbStub: DurableObjectStub<DatabaseDO>,
  auth: AuthContext,
  files: TestSiteFiles,
  options?: DeployTestSiteOptions,
): Promise<{ commitOid: string; treeOid: string; ref: string }> {
  const refName = options?.ref ?? DEPLOY_REF;
  const info = await dbStub.gitInfoRefs(auth, "git-receive-pack");
  const infoText = new TextDecoder().decode(info.body);
  const oldOid = parseRefOid(infoText, refName);
  const { commitOid, treeOid, body } = buildReceivePackPayload(files, oldOid, refName, options);
  const reply = await dbStub.gitReceivePack(auth, body);
  const replyText = new TextDecoder().decode(reply.body);
  if (replyText.includes("ng ")) {
    throw new Error(`gitReceivePack failed: ${replyText}`);
  }
  return { commitOid, treeOid, ref: refName };
}
