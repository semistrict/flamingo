import {
  buildGitTreeFromFiles,
  buildPackfile,
  concatBytes,
  createGitCommit,
  decodePktLines,
  encodePktLine,
  FLUSH_PKT,
  ZERO_OID,
} from "@flamingo/core/git";
import { sha256Hex } from "@flamingo/core";
import {
  encodeSiteBuildFiles,
  isSecretWrite,
  SiteBuildCreateSchema,
  type AuthContext,
  type BindingScheduleCreateInput,
  type SiteBuildCreate,
  type SiteBuildCreated,
  type SiteBuildInfo,
  type SiteBuildSettings,
  type SiteRulesBundle,
  type FullTextFieldsSpec,
  type IndexedFieldsSpec,
  type TriggerSpec,
  type VectorFieldsSpec,
} from "@flamingo/protocol";
import type { DatabaseDO } from "../src/dos/database-do.ts";
import { MAIN_REF } from "../src/dos/git-refs.ts";

export type TestSiteFiles = Record<string, string | Uint8Array> | Map<string, string | Uint8Array>;

export interface PushTestFilesOptions {
  /** Default `refs/heads/main`. */
  ref?: string;
  message?: string;
  /** Replace the branch's history, as `git push --force` does. */
  force?: boolean;
}

export interface DeployTestSiteOptions {
  settings?: SiteBuildSettings;
  /** Deploy as a build of this commit, unless that is stale. Default: of `main`, whatever is live. */
  sourceCommit?: string;
}

interface PushedCommit {
  commitOid: string;
  treeOid: string;
  ref: string;
}

export interface DeployTestConfigInput {
  rules?: string;
  indexes?: SiteRulesBundle["indexes"];
  indexedFields?: SiteRulesBundle["indexedFields"];
  fullTextFields?: SiteRulesBundle["fullTextFields"];
  vectorFields?: SiteRulesBundle["vectorFields"];
  /** Map of API id -> manifest object (or `null` to delete when merging). Inline `{ $secret: "..." }` is stripped to `null` before committing and applied via `setApiSecret` when using DO helpers. */
  apis?: Record<string, Record<string, unknown> | null>;
  /** Map of binding name -> its module (or `null` to delete when merging). Without a description, the manifest has nothing of it. */
  bindings?: Record<string, { description?: string; source: string } | null>;
  schedules?: BindingScheduleCreateInput[];
  triggers?: TriggerSpec[];
  /** Extra raw files to add to the commit tree. */
  files?: TestSiteFiles;
  ref?: string;
  message?: string;
  /** When true (default for DO helpers), merges into the existing `refs/heads/main` tree. */
  merge?: boolean;
}

const textDecoder = new TextDecoder();

function normalizeFileMap(files: TestSiteFiles): Map<string, string | Uint8Array> {
  const entries = files instanceof Map ? [...files.entries()] : Object.entries(files);
  return new Map(entries.map(([key, body]) => [key.replace(/^\/+/, "") || "index.html", body]));
}

function parseRefOid(infoRefsBody: string, refName: string): string {
  const escaped = refName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`([0-9a-f]{40}) ${escaped}(?:\\0|\\r?\\n|$)`).exec(infoRefsBody);
  return match?.[1] ?? ZERO_OID;
}

function commitTestFiles(files: TestSiteFiles, parentOid: string, options?: PushTestFilesOptions) {
  const { rootTreeOid, objects } = buildGitTreeFromFiles(normalizeFileMap(files));
  const commit = createGitCommit({
    tree: rootTreeOid,
    parents: parentOid !== ZERO_OID && !options?.force ? [parentOid] : [],
    message: options?.message ?? "Push test files",
    timestampSec: Math.floor(Date.now() / 1000),
  });
  return { commit, rootTreeOid, objects: [...objects, commit] };
}

function packTestCommit(files: TestSiteFiles, parentOid: string, options?: PushTestFilesOptions) {
  const { objects, ...commit } = commitTestFiles(files, parentOid, options);
  return { ...commit, pack: buildPackfile(objects) };
}

function buildReceivePackPayload(
  files: TestSiteFiles,
  oldOid: string,
  refName: string,
  options?: PushTestFilesOptions,
): { commitOid: string; treeOid: string; body: Uint8Array } {
  const { commit, rootTreeOid, pack } = packTestCommit(files, oldOid, options);
  const body = concatBytes([
    encodePktLine(`${oldOid} ${commit.oid} ${refName}\0report-status\n`),
    FLUSH_PKT,
    pack,
  ]);
  return { commitOid: commit.oid, treeOid: rootTreeOid, body };
}

function extractAndSanitizeApiSecrets(
  value: unknown,
  prefix = "",
  collected: Array<{ field: string; plaintext: string }> = [],
): { sanitized: unknown; secrets: Array<{ field: string; plaintext: string }> } {
  if (isSecretWrite(value)) {
    collected.push({ field: prefix, plaintext: value.$secret });
    return { sanitized: null, secrets: collected };
  }
  if (Array.isArray(value)) {
    return {
      sanitized: value.map((item, i) => extractAndSanitizeApiSecrets(item, `${prefix}[${i}]`, collected).sanitized),
      secrets: collected,
    };
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const next = prefix ? `${prefix}.${k}` : k;
      out[k] = extractAndSanitizeApiSecrets(v, next, collected).sanitized;
    }
    return { sanitized: out, secrets: collected };
  }
  return { sanitized: value, secrets: collected };
}

function bindingSourcePath(name: string): string {
  return `bindings/${name.toLowerCase().replaceAll("_", "-")}.ts`;
}

function buildConfigTree(
  config: DeployTestConfigInput,
  baseFiles?: Map<string, string | Uint8Array>,
): {
  files: Map<string, string | Uint8Array>;
  apiSecrets: Array<{ apiId: string; field: string; plaintext: string }>;
} {
  const files = new Map<string, string | Uint8Array>(baseFiles ?? []);
  const apiSecrets: Array<{ apiId: string; field: string; plaintext: string }> = [];

  let manifest: Record<string, unknown> = {};
  const existingManifest = files.get("flamingo.jsonc") ?? files.get("flamingo.json");
  if (existingManifest !== undefined) {
    try {
      const text = typeof existingManifest === "string" ? existingManifest : textDecoder.decode(existingManifest);
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        manifest = parsed as Record<string, unknown>;
      }
    } catch {
      manifest = {};
    }
  }

  if (config.rules !== undefined) {
    files.set("flamingo.rules", config.rules);
  }
  if (config.indexes !== undefined) {
    if (config.indexes.length > 0) manifest.indexes = config.indexes;
    else delete manifest.indexes;
  }
  if (config.indexedFields !== undefined) {
    if (config.indexedFields.length > 0) manifest.indexedFields = config.indexedFields;
    else delete manifest.indexedFields;
  }
  if (config.fullTextFields !== undefined) {
    if (config.fullTextFields.length > 0) manifest.fullTextFields = config.fullTextFields;
    else delete manifest.fullTextFields;
  }
  if (config.vectorFields !== undefined) {
    if (config.vectorFields.length > 0) manifest.vectorFields = config.vectorFields;
    else delete manifest.vectorFields;
  }

  if (config.apis !== undefined) {
    for (const [id, rawApi] of Object.entries(config.apis)) {
      const jsoncPath = `apis/${id}.jsonc`;
      const jsonPath = `apis/${id}.json`;
      if (rawApi === null) {
        files.delete(jsoncPath);
        files.delete(jsonPath);
        if (manifest.apis && typeof manifest.apis === "object" && !Array.isArray(manifest.apis)) {
          delete (manifest.apis as Record<string, unknown>)[id];
        }
      } else {
        const { sanitized, secrets } = extractAndSanitizeApiSecrets(rawApi);
        for (const s of secrets) {
          apiSecrets.push({ apiId: id, field: s.field, plaintext: s.plaintext });
        }
        files.delete(jsonPath);
        files.set(jsoncPath, JSON.stringify(sanitized, null, 2));
      }
    }
  }

  if (config.bindings !== undefined) {
    const bindingsMap: Record<string, { description: string; source: string }> =
      manifest.bindings && typeof manifest.bindings === "object" && !Array.isArray(manifest.bindings)
        ? { ...(manifest.bindings as Record<string, { description: string; source: string }>) }
        : {};
    for (const [name, spec] of Object.entries(config.bindings)) {
      const relPath = bindingsMap[name]?.source ?? bindingSourcePath(name);
      if (spec === null) {
        delete bindingsMap[name];
        files.delete(relPath);
        files.delete(bindingSourcePath(name));
      } else {
        const targetPath = bindingSourcePath(name);
        files.set(targetPath, spec.source);
        if (spec.description) bindingsMap[name] = { description: spec.description, source: targetPath };
        else delete bindingsMap[name];
      }
    }
    if (Object.keys(bindingsMap).length > 0) manifest.bindings = bindingsMap;
    else delete manifest.bindings;
  }

  if (config.schedules !== undefined) {
    manifest.schedules = config.schedules;
  }
  if (config.triggers !== undefined) manifest.triggers = config.triggers;

  if (Object.keys(manifest).length > 0) {
    files.delete("flamingo.json");
    files.set("flamingo.jsonc", JSON.stringify(manifest, null, 2));
  } else {
    files.delete("flamingo.jsonc");
    files.delete("flamingo.json");
  }

  if (config.files) {
    const entries = config.files instanceof Map ? [...config.files.entries()] : Object.entries(config.files);
    for (const [rawKey, body] of entries) {
      const clean = rawKey.replace(/^\/+/, "");
      if (clean) files.set(clean, body);
    }
  }

  return { files, apiSecrets };
}

type FetchFn = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export interface TestSiteAddress {
  origin?: string;
  orgId: string;
  databaseId: string;
  headers: Record<string, string>;
}

function siteApiUrl({ origin = "https://flamingo.test", orgId, databaseId }: TestSiteAddress): string {
  return `${origin}/v1/orgs/${encodeURIComponent(orgId)}/sites/${encodeURIComponent(databaseId)}`;
}

async function refOidHttp(fetchFn: FetchFn, site: TestSiteAddress, refName: string): Promise<string> {
  const res = await fetchFn(`${siteApiUrl(site)}/git/info/refs?service=git-receive-pack`, { headers: site.headers });
  if (!res.ok) throw new Error(`git info/refs failed (${res.status}): ${await res.text()}`);
  return parseRefOid(textDecoder.decode(await res.arrayBuffer()), refName);
}

/** What a commit builds to: its files, by their paths in the site, and the settings of its pages. */
export interface TestBuild {
  files: Record<string, string>;
  settings?: SiteBuildSettings;
}

/** Upload what `commit` builds to, as the CLI does before it pushes that commit. */
export async function uploadTestBuildHttp(fetchFn: FetchFn, site: TestSiteAddress, commit: string, build: TestBuild): Promise<string> {
  const files = await Promise.all(Object.entries(build.files).map(([path, body]) => testBuildFile(path, body)));
  const post = async (path: string, body: BodyInit) => {
    const res = await fetchFn(`${siteApiUrl(site)}/builds${path}`, { method: "POST", headers: site.headers, body });
    if (!res.ok) throw new Error(`Uploading a build failed (${res.status}): ${await res.text()}`);
    return res;
  };
  const { buildId, missing } = (await (
    await post("", JSON.stringify({
      sourceCommit: commit,
      forPush: true,
      settings: build.settings ?? {},
      files: files.map(({ path, hash, size }) => ({ path, hash, size })),
    } satisfies SiteBuildCreate))
  ).json()) as SiteBuildCreated;
  if (missing.length > 0) await post(`/${buildId}/files`, encodeSiteBuildFiles(files.filter(({ hash }) => missing.includes(hash))));
  return buildId;
}

/** Commit files to a branch of a site and push it over HTTP (`SELF.fetch`), as `git push` does. */
export async function pushTestFilesHttp(
  fetchFn: FetchFn,
  params: TestSiteAddress & { files: TestSiteFiles; build?: TestBuild } & PushTestFilesOptions,
): Promise<PushedCommit> {
  const ref = params.ref ?? MAIN_REF;
  const { commitOid, treeOid, body } = buildReceivePackPayload(params.files, await refOidHttp(fetchFn, params, ref), ref, params);
  if (params.build) await uploadTestBuildHttp(fetchFn, params, commitOid, params.build);
  const pushRes = await fetchFn(`${siteApiUrl(params)}/git/git-receive-pack`, {
    method: "POST",
    headers: { ...params.headers, "Content-Type": "application/x-git-receive-pack-request" },
    body: new Uint8Array(body),
  });
  const replyText = textDecoder.decode(await pushRes.arrayBuffer());
  if (!pushRes.ok || !replyText.includes("unpack ok") || replyText.includes("ng ")) {
    throw new Error(`git-receive-pack failed (${pushRes.status}): ${replyText}`);
  }
  return { commitOid, treeOid, ref };
}

export interface PushReply {
  /** Why the ref did not move; `null` when it did. */
  refused: string | null;
  /** What `git push` shows as `remote:` lines. */
  remote: string[];
}

/** Move a branch to a commit the site has already, as `git push` does, and answer what Git would show. */
export async function moveBranchHttp(
  fetchFn: FetchFn,
  params: TestSiteAddress & { ref?: string; commitOid: string; pack?: Uint8Array },
): Promise<PushReply> {
  const { refused, remote } = await moveBranchesHttp(fetchFn, { ...params, branches: { [params.ref ?? MAIN_REF]: params.commitOid } });
  return { refused: Object.values(refused)[0]!, remote };
}

/** Start branches of a site, each with files of its own, in one push, as `git push --all` does. */
export async function pushNewBranchesHttp(fetchFn: FetchFn, params: TestSiteAddress & { branches: Record<string, TestSiteFiles> }) {
  const commits = Object.entries(params.branches).map(([ref, files]) => ({ ref, ...commitTestFiles(files, ZERO_OID) }));
  const objects = new Map(commits.flatMap((commit) => commit.objects.map((object) => [object.oid, object])));
  const branches = Object.fromEntries(commits.map(({ ref, commit }) => [ref, commit.oid]));
  return moveBranchesHttp(fetchFn, { ...params, branches, pack: buildPackfile([...objects.values()]) });
}

/** Move several branches in one push. Those `null` are deleted. `refused` says of each what {@link PushReply} does. */
export async function moveBranchesHttp(
  fetchFn: FetchFn,
  params: TestSiteAddress & { branches: Record<string, string | null>; pack?: Uint8Array },
): Promise<{ refused: Record<string, string | null>; remote: string[] }> {
  const refs = Object.keys(params.branches);
  const olds = await Promise.all(refs.map((ref) => refOidHttp(fetchFn, params, ref)));
  const commands = refs.map((ref, i) => `${olds[i]} ${params.branches[ref] ?? ZERO_OID} ${ref}`);
  const res = await fetchFn(`${siteApiUrl(params)}/git/git-receive-pack`, {
    method: "POST",
    headers: { ...params.headers, "Content-Type": "application/x-git-receive-pack-request" },
    body: new Uint8Array(
      concatBytes([
        ...commands.map((command, i) => encodePktLine(i === 0 ? `${command}\0report-status delete-refs side-band-64k\n` : `${command}\n`)),
        FLUSH_PKT,
        params.pack ?? new Uint8Array(0),
      ]),
    ),
  });
  if (!res.ok) throw new Error(`git-receive-pack failed (${res.status}): ${await res.text()}`);
  const bands = decodePktLines(new Uint8Array(await res.arrayBuffer())).lines.flatMap((line) => (line.kind === "data" ? [line.bytes] : []));
  const band = (channel: number) => concatBytes(bands.filter((bytes) => bytes[0] === channel).map((bytes) => bytes.subarray(1)));
  const report = decodePktLines(band(1)).lines.flatMap((line) => (line.kind === "data" ? [line.text.trimEnd()] : []));
  const refused = refs.map((ref) => {
    const status = report.find((line) => line === `ok ${ref}` || line.startsWith(`ng ${ref} `));
    if (!status) throw new Error(`git-receive-pack answered no status of ${ref}: ${report.join(" | ")}`);
    return [ref, status.startsWith("ok ") ? null : status.slice(`ng ${ref} `.length)];
  });
  return { refused: Object.fromEntries(refused), remote: textDecoder.decode(band(2)).split("\n").filter(Boolean) };
}

/** Like {@link pushTestFilesHttp}, for a push that may be refused. */
export async function tryPushTestFilesHttp(
  fetchFn: FetchFn,
  params: TestSiteAddress & { files: TestSiteFiles } & PushTestFilesOptions,
): Promise<PushReply> {
  const ref = params.ref ?? MAIN_REF;
  const { commit, pack } = packTestCommit(params.files, await refOidHttp(fetchFn, params, ref), params);
  return moveBranchHttp(fetchFn, { ...params, ref, commitOid: commit.oid, pack });
}

/** The requests that make a build live, over HTTP or on a `DatabaseDO` stub. */
interface BuildApi {
  mainOid(): Promise<string>;
  create(build: SiteBuildCreate): Promise<SiteBuildCreated>;
  upload(buildId: string, body: Uint8Array<ArrayBuffer>): Promise<unknown>;
  publish(buildId: string): Promise<SiteBuildInfo>;
}

/** What {@link deployTestSiteHttp} sends of a file. */
export async function testBuildFile(path: string, body: string | Uint8Array) {
  const content = typeof body === "string" ? new TextEncoder().encode(body) : body;
  return { path, content, hash: await sha256Hex(content), size: content.byteLength };
}

/** Stands in for the source of a site whose repository is empty. */
const UNKNOWN_COMMIT = "1".repeat(40);

async function deployTestBuild(
  api: BuildApi,
  siteFiles: TestSiteFiles,
  { settings, sourceCommit }: DeployTestSiteOptions = {},
): Promise<SiteBuildInfo> {
  const files = await Promise.all([...normalizeFileMap(siteFiles)].map(([path, body]) => testBuildFile(path, body)));
  const main = await api.mainOid();
  const { buildId, missing } = await api.create({
    sourceCommit: sourceCommit ?? (main === ZERO_OID ? UNKNOWN_COMMIT : main),
    force: sourceCommit === undefined,
    settings,
    files: files.map(({ path, hash, size }) => ({ path, hash, size })),
  });
  if (missing.length > 0) {
    await api.upload(buildId, encodeSiteBuildFiles(missing.map((hash) => files.find((file) => file.hash === hash)!)));
  }
  return api.publish(buildId);
}

/** Deploy files as a build of a site, over HTTP (`SELF.fetch`), as `flamingo deploy` does. */
export async function deployTestSiteHttp(
  fetchFn: FetchFn,
  params: TestSiteAddress & { files: TestSiteFiles } & DeployTestSiteOptions,
): Promise<SiteBuildInfo> {
  const post = async <T>(path: string, body?: BodyInit): Promise<T> => {
    const res = await fetchFn(`${siteApiUrl(params)}/builds${path}`, { method: "POST", headers: params.headers, body });
    if (!res.ok) throw new Error(`POST builds${path} failed (${res.status}): ${await res.text()}`);
    return (await res.json()) as T;
  };
  return deployTestBuild(
    {
      mainOid: () => refOidHttp(fetchFn, params, MAIN_REF),
      create: (build) => post("", JSON.stringify(build)),
      upload: (buildId, body) => post(`/${buildId}/files`, body),
      publish: (buildId) => post(`/${buildId}/publish`),
    },
    params.files,
    params,
  );
}

/**
 * Push declarative Git configuration (`flamingo.rules`, `flamingo.jsonc`, `apis/*`, `bindings/*`,
 * `schedules`) to `refs/heads/main` over HTTP (`SELF.fetch`).
 */
export async function deployTestConfigHttp(
  fetchFn: FetchFn,
  params: TestSiteAddress & DeployTestConfigInput,
): Promise<PushedCommit & { apiSecrets: Array<{ apiId: string; field: string; plaintext: string }> }> {
  const { files, apiSecrets } = buildConfigTree(params);
  const result = await pushTestFilesHttp(fetchFn, {
    origin: params.origin,
    orgId: params.orgId,
    databaseId: params.databaseId,
    headers: params.headers,
    ref: params.ref ?? MAIN_REF,
    message: params.message ?? "Deploy test config",
    files,
  });
  return { ...result, apiSecrets };
}

async function refOidDo(dbStub: DurableObjectStub<DatabaseDO>, auth: AuthContext, refName: string): Promise<string> {
  const info = await dbStub.gitInfoRefs(auth, "git-receive-pack");
  return parseRefOid(textDecoder.decode(info.body), refName);
}

/** Commit files to a branch of a site and push it to a `DatabaseDO` stub. */
export async function pushTestFilesDo(
  dbStub: DurableObjectStub<DatabaseDO>,
  auth: AuthContext,
  files: TestSiteFiles,
  options: PushTestFilesOptions = {},
): Promise<PushedCommit> {
  const ref = options.ref ?? MAIN_REF;
  const { commitOid, treeOid, body } = buildReceivePackPayload(files, await refOidDo(dbStub, auth, ref), ref, options);
  const replyText = textDecoder.decode((await dbStub.gitReceivePack(auth, body)).body);
  if (replyText.includes("ng ")) throw new Error(`gitReceivePack failed: ${replyText}`);
  return { commitOid, treeOid, ref };
}

/** Deploy files as a build of a site, on a `DatabaseDO` stub. */
export async function deployTestSiteDo(
  dbStub: DurableObjectStub<DatabaseDO>,
  auth: AuthContext,
  files: TestSiteFiles,
  options?: DeployTestSiteOptions,
): Promise<SiteBuildInfo> {
  return deployTestBuild(
    {
      mainOid: () => refOidDo(dbStub, auth, MAIN_REF),
      create: async (build) => dbStub.createSiteBuild(auth, SiteBuildCreateSchema.parse(build)),
      upload: async (buildId, body) => dbStub.uploadSiteBuildFiles(auth, buildId, body),
      publish: async (buildId) => dbStub.publishSiteBuild(auth, buildId),
    },
    files,
    options,
  );
}

/**
 * Push declarative Git configuration (`flamingo.rules`, `flamingo.jsonc`, `apis/*`, `bindings/*`,
 * `schedules`) to `refs/heads/main` directly on a `DatabaseDO` stub.
 *
 * By default (`merge: true`), preserves existing files on `refs/heads/main` so incremental test
 * setup calls (e.g. deploy rules, then add a binding, then add an API) compose cleanly. Any
 * `{ $secret: "<plaintext>" }` fields in `apis` are stripped to `null` before committing and
 * sealed into `_secrets` via `dbStub.setApiSecret(...)` right after the push succeeds.
 */
export async function deployTestConfigDo(
  dbStub: DurableObjectStub<DatabaseDO>,
  auth: AuthContext,
  config: DeployTestConfigInput,
): Promise<PushedCommit> {
  const refName = config.ref ?? MAIN_REF;
  let baseFiles: Map<string, string | Uint8Array> | undefined;
  if (config.merge !== false) {
    const snapshots = await dbStub.exportGitSiteSnapshots();
    const existing = snapshots.find((s) => s.ref === refName);
    if (existing) {
      baseFiles = new Map(existing.files.map((f) => [f.path, f.body]));
    }
  }
  const { files, apiSecrets } = buildConfigTree(config, baseFiles);
  const res = await pushTestFilesDo(dbStub, auth, files, {
    ref: refName,
    message: config.message ?? "Deploy test config",
  });
  for (const secret of apiSecrets) {
    await dbStub.setApiSecret(auth, secret.apiId, secret.field, secret.plaintext);
  }
  return res;
}

/**
 * Convenience wrapper for migrating `db.rulesApply(auth, bundle)` calls in tests to Git pushes
 * on `refs/heads/main`.
 */
export async function applyTestRulesDo(
  dbStub: DurableObjectStub<DatabaseDO>,
  auth: AuthContext,
  bundle: string | SiteRulesBundle,
): Promise<{ version: number; commitOid: string }> {
  const config: DeployTestConfigInput =
    typeof bundle === "string"
      ? { rules: bundle }
      : {
          rules: bundle.rules,
          indexes: bundle.indexes ?? [],
          indexedFields: bundle.indexedFields ?? [],
          fullTextFields: bundle.fullTextFields ?? [],
          vectorFields: bundle.vectorFields ?? [],
        };
  const { commitOid } = await deployTestConfigDo(dbStub, auth, config);
  const active = await dbStub.rulesGet(auth);
  return { version: active.version, commitOid };
}
