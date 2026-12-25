import {
  buildGitTreeFromFiles,
  buildPackfile,
  concatBytes,
  createGitCommit,
  encodePktLine,
  FLUSH_PKT,
  ZERO_OID,
} from "@flamingo/core/git";
import {
  isSecretWrite,
  type AuthContext,
  type BindingScheduleCreateInput,
  type CompositeIndexSpec,
  type SiteRulesBundle,
  type FullTextFieldsSpec,
  type IndexedFieldsSpec,
  type SiteThemeMode,
  type TriggerSpec,
  type VectorFieldsSpec,
} from "@flamingo/protocol";
import type { DatabaseDO } from "../src/dos/database-do.ts";
import { DEPLOY_MANIFEST_FILE, DEPLOY_REF, MAIN_REF, type GitDeployManifest } from "../src/dos/git-site-serving.ts";

export type TestSiteFiles = Record<string, string | Uint8Array> | Map<string, string | Uint8Array>;

export interface DeployTestSiteOptions {
  ref?: string;
  manifest?: GitDeployManifest & {
    spa?: boolean;
    hideChrome?: boolean;
    comments?: boolean;
    presence?: boolean;
    theme?: SiteThemeMode;
    cacheControl?: string;
    redirects?: Record<string, string>;
  };
  message?: string;
}

export interface DeployTestConfigInput {
  rules?: string;
  indexes?: SiteRulesBundle["indexes"];
  indexedFields?: SiteRulesBundle["indexedFields"];
  fullTextFields?: SiteRulesBundle["fullTextFields"];
  vectorFields?: SiteRulesBundle["vectorFields"];
  /** Map of API id -> manifest object (or `null` to delete when merging). Inline `{ $secret: "..." }` is stripped to `null` before committing and applied via `setApiSecret` when using DO helpers. */
  apis?: Record<string, Record<string, unknown> | null>;
  /** Map of binding name -> `{ description, source }` (or `null` to delete when merging). */
  bindings?: Record<string, { description: string; source: string } | null>;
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
        bindingsMap[name] = { description: spec.description, source: targetPath };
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

/**
 * Push a static site tree directly to a database's Git repository (`refs/flamingo/deploy` by default)
 * over HTTP (`SELF.fetch`) in integration tests.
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
  const baseUrl = `${origin}/v1/orgs/${encodeURIComponent(params.orgId)}/sites/${encodeURIComponent(params.databaseId)}/git`;

  const infoRes = await fetchFn(`${baseUrl}/info/refs?service=git-receive-pack`, {
    headers: params.headers,
  });
  if (!infoRes.ok) {
    throw new Error(`git info/refs failed (${infoRes.status}): ${await infoRes.text()}`);
  }
  const infoText = textDecoder.decode(new Uint8Array(await infoRes.arrayBuffer()));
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
  const replyText = textDecoder.decode(new Uint8Array(await pushRes.arrayBuffer()));
  if (!pushRes.ok || !replyText.includes("unpack ok") || replyText.includes("ng ")) {
    throw new Error(`git-receive-pack failed (${pushRes.status}): ${replyText}`);
  }
  return { commitOid, treeOid, ref: refName };
}

/**
 * Push declarative Git configuration (`flamingo.rules`, `flamingo.jsonc`, `apis/*`, `bindings/*`,
 * `schedules`) to `refs/heads/main` over HTTP (`SELF.fetch`).
 */
export async function deployTestConfigHttp(
  fetchFn: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
  params: {
    origin?: string;
    orgId: string;
    databaseId: string;
    headers: Record<string, string>;
  } & DeployTestConfigInput,
): Promise<{ commitOid: string; treeOid: string; ref: string; apiSecrets: Array<{ apiId: string; field: string; plaintext: string }> }> {
  const { files, apiSecrets } = buildConfigTree(params);
  const result = await deployTestSiteHttp(fetchFn, {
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
  const infoText = textDecoder.decode(info.body);
  const oldOid = parseRefOid(infoText, refName);
  const { commitOid, treeOid, body } = buildReceivePackPayload(files, oldOid, refName, options);
  const reply = await dbStub.gitReceivePack(auth, body);
  const replyText = textDecoder.decode(reply.body);
  if (replyText.includes("ng ")) {
    throw new Error(`gitReceivePack failed: ${replyText}`);
  }
  return { commitOid, treeOid, ref: refName };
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
): Promise<{ commitOid: string; treeOid: string; ref: string }> {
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
  const res = await deployTestSiteDo(dbStub, auth, files, {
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
