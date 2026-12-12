import {
  formatHtmlLintSummary,
  inferMime,
  isHtmlPage,
  lintPageHtml,
  parseRules,
  printRules,
  sha256Hex,
} from "@flamingo/core";
import type { SyncCommitOptions, SyncCommitReport, VirtualFile } from "@flamingo/core/ssh";
import {
  bindingSourceFile,
  DatabaseProjectManifestSchema,
  DEFAULT_APIS_DIR,
  DEFAULT_BINDINGS_DIR,
  DEFAULT_PAGES_DIR,
  DEFAULT_RULES_FILENAME,
  doNames,
  FlamingoError,
  isSecretEnvRef,
  isSecretRef,
  isSecretWrite,
  MAX_BATCH_OPS,
  MAX_PROXY_ASSET_BYTES,
  MAX_QUERY_LIMIT,
  PageApiSchema,
  parseBindingDefinition,
  parseJsonc,
  PROJECT_MANIFEST_FILENAME,
  ProjectApiSpecSchema,
  RESERVED_PAGES_COLLECTION,
  type ActiveRulesBundle,
  type AuthContext,
  type BatchOperation,
  type BindingDefinition,
  type CompositeIndexSpec,
  type DatabaseProjectManifest,
  type DatabaseTemplateInfo,
  type DatabaseTemplateInput,
  type ExpandedAsset,
  type FullTextFieldsSpec,
  type IndexedFieldsSpec,
  type InstalledBinding,
  type InstalledExtensionRecord,
  type PageApi,
  type PageThemeMode,
  type ProjectApiSpec,
  type ProjectBindingSpec,
  type ProjectPageRouteOverride,
  type ProjectPagesConfig,
  type QueryResponse,
  type RecordEnvelope,
  type RulesPlanResult,
  type VectorFieldsSpec,
} from "@flamingo/protocol";
import { assetStore } from "../asset-store.ts";
import { buildFlamingoBackend } from "../backend.ts";
import type { Env } from "../env.ts";
import type { SyncScope } from "./token.ts";

const INLINE_TEXT_MAX_BYTES = 64 * 1024;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function utf8(text: string): Uint8Array<ArrayBuffer> {
  const raw = textEncoder.encode(text);
  const out = new Uint8Array(new ArrayBuffer(raw.byteLength));
  out.set(raw);
  return out;
}

function isoToUnixSec(iso: string | undefined, fallback: number): number {
  if (!iso) return fallback;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : fallback;
}

function asExpandedAsset(value: unknown): ExpandedAsset | null {
  if (!value || typeof value !== "object") return null;
  const rec = value as Record<string, unknown>;
  if (typeof rec.$asset !== "string") return null;
  return rec as unknown as ExpandedAsset;
}

async function pageIdForRoute(route: string): Promise<string> {
  return `pg_${(await sha256Hex(route)).slice(0, 20)}`;
}

function isHtmlType(contentType: string): boolean {
  return contentType.toLowerCase().includes("text/html");
}

function canonicalizeRules(source: string): string {
  try {
    return printRules(parseRules(source)).trim();
  } catch {
    return source.trim();
  }
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
}

function normalizeIndexes(indexes: readonly CompositeIndexSpec[]): CompositeIndexSpec[] {
  return [...indexes]
    .map((idx) => ({
      name: idx.name,
      collection: idx.collection,
      collectionGroup: Boolean(idx.collectionGroup),
      fields: idx.fields.map((f) => ({ field: f.field, dir: f.dir ?? "asc" })),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function normalizeMatchFields<T extends { match: string; fields: string[] }>(specs: readonly T[]): T[] {
  return [...specs]
    .map((s) => ({ ...s, fields: [...s.fields].sort() }))
    .sort((a, b) => a.match.localeCompare(b.match));
}

function normalizeFullTextFields(specs: readonly FullTextFieldsSpec[]): FullTextFieldsSpec[] {
  return normalizeMatchFields(specs.map(({ match, fields }) => ({ match, fields })));
}

function normalizeVectorFields(specs: readonly VectorFieldsSpec[]): VectorFieldsSpec[] {
  return [...specs]
    .map((s) => ({
      match: s.match,
      fields: Object.fromEntries(
        Object.entries(s.fields)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, v]) => [k, { dimensions: v.dimensions, metric: v.metric ?? "cosine" }]),
      ),
    }))
    .sort((a, b) => a.match.localeCompare(b.match));
}

interface LiveApiRecord {
  id: string;
  name?: string;
  description?: string;
  hosts: string[];
  paths?: string[];
  methods?: string[];
  auth: Record<string, unknown>;
}

function redactApiSecretsForDisk(api: LiveApiRecord): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (api.name !== undefined) out.name = api.name;
  if (api.description !== undefined) out.description = api.description;
  out.hosts = api.hosts;
  if (api.paths && !(api.paths.length === 1 && api.paths[0] === "/")) out.paths = api.paths;
  if (api.methods && api.methods.length < 6) out.methods = api.methods;

  const auth = api.auth;
  if (auth.type === "none") {
    out.auth = { type: "none" };
  } else if (auth.type === "headers") {
    const redactMap = (m: unknown): Record<string, unknown> => {
      if (!m || typeof m !== "object") return {};
      return Object.fromEntries(
        Object.entries(m as Record<string, unknown>).map(([k, v]) => [k, isSecretRef(v) ? null : v]),
      );
    };
    const headers = redactMap(auth.headers);
    const query = redactMap(auth.query);
    out.auth = {
      type: "headers",
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      ...(Object.keys(query).length > 0 ? { query } : {}),
    };
  } else if (auth.type === "oauth2") {
    const copy: Record<string, unknown> = { ...auth };
    if (isSecretRef(copy.clientSecret)) copy.clientSecret = null;
    out.auth = copy;
  } else {
    out.auth = auth;
  }
  return out;
}

function resolveApiCredentialField(
  localValue: unknown,
  existingValue: unknown,
  fieldPath: string,
  notes: { hasSecretWrite: boolean },
): unknown {
  if (localValue === null || localValue === undefined) {
    return isSecretRef(existingValue) ? existingValue : null;
  }
  if (isSecretEnvRef(localValue)) {
    if (isSecretRef(existingValue)) return existingValue;
    throw new FlamingoError(
      "INVALID_QUERY",
      `API field '${fieldPath}' uses $secretEnv ('${localValue.$secretEnv}'), which is only available to local CLI sync.`,
      {
        hint: "Set the field to null in the JSONC file and populate the secret via MCP apis_manage({ action: 'request_secret' }).",
      },
    );
  }
  if (isSecretWrite(localValue)) {
    notes.hasSecretWrite = true;
    return localValue;
  }
  if (isSecretRef(localValue)) {
    if (isSecretRef(existingValue)) return existingValue;
    throw new FlamingoError(
      "INVALID_QUERY",
      `Field '${fieldPath}' references an existing secret, but none is stored on the database.`,
    );
  }
  return localValue;
}

function resolveApiForInstall(
  id: string,
  spec: ProjectApiSpec,
  existing: LiveApiRecord | undefined,
): { api: PageApi; hasSecretWrite: boolean } {
  const notes = { hasSecretWrite: false };
  const existingAuth = (existing?.auth ?? {}) as Record<string, unknown>;

  let resolvedAuth: unknown;
  if (spec.auth.type === "none" || spec.auth.type === "connection") {
    resolvedAuth = spec.auth;
  } else if (spec.auth.type === "headers") {
    const existingHeaders = (existingAuth.type === "headers" && typeof existingAuth.headers === "object" && existingAuth.headers
      ? existingAuth.headers
      : {}) as Record<string, unknown>;
    const existingQuery = (existingAuth.type === "headers" && typeof existingAuth.query === "object" && existingAuth.query
      ? existingAuth.query
      : {}) as Record<string, unknown>;

    const headers: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(spec.auth.headers)) {
      headers[k] = resolveApiCredentialField(v, existingHeaders[k], `${id}.auth.headers.${k}`, notes);
    }
    const query: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(spec.auth.query)) {
      query[k] = resolveApiCredentialField(v, existingQuery[k], `${id}.auth.query.${k}`, notes);
    }
    resolvedAuth = { type: "headers", headers, query };
  } else {
    const existingSecret = existingAuth.type === "oauth2" ? existingAuth.clientSecret : undefined;
    const clientSecret = resolveApiCredentialField(
      spec.auth.clientSecret,
      existingSecret,
      `${id}.auth.clientSecret`,
      notes,
    );
    resolvedAuth = { ...spec.auth, clientSecret };
  }

  const api = PageApiSchema.parse({
    ...(spec.name !== undefined ? { name: spec.name } : {}),
    ...(spec.description !== undefined ? { description: spec.description } : {}),
    hosts: spec.hosts,
    paths: spec.paths,
    methods: spec.methods,
    auth: resolvedAuth,
  });
  return { api, hasSecretWrite: notes.hasSecretWrite };
}

function normalizeApiForComparison(api: {
  name?: string;
  description?: string;
  hosts: string[];
  paths?: string[];
  methods?: string[];
  auth: Record<string, unknown>;
}): unknown {
  const stripSecretMeta = (v: unknown): unknown => {
    if (isSecretRef(v)) return { $secret: true };
    if (v && typeof v === "object" && !Array.isArray(v)) {
      return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, val]) => [k, stripSecretMeta(val)]));
    }
    return v;
  };
  return {
    name: api.name ?? null,
    description: api.description ?? null,
    hosts: [...api.hosts],
    paths: api.paths ?? ["/"],
    methods: api.methods ?? ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"],
    auth: stripSecretMeta(api.auth),
  };
}

function inferPagesManifestConfig(pages: readonly RecordEnvelope[], pagesDirRel: string): ProjectPagesConfig {
  const summaries = pages
    .filter((r) => typeof r.data.route === "string")
    .map((r) => ({
      route: String(r.data.route),
      contentType: typeof r.data.contentType === "string" ? r.data.contentType : "application/octet-stream",
      cacheControl: typeof r.data.cacheControl === "string" ? r.data.cacheControl : "private, no-store",
      spaFallback: Boolean(r.data.spaFallback),
      hideChrome: Boolean(r.data.hideChrome),
      theme: (r.data.theme === "flamingo" || r.data.theme === "none" ? r.data.theme : "inherit") as PageThemeMode,
    }));

  const htmlPages = summaries.filter((p) => isHtmlType(p.contentType));
  const indexPage = summaries.find((p) => p.route === "/index.html");
  const spa = indexPage?.spaFallback === true;
  const hideChrome = htmlPages.length > 0 && htmlPages.every((p) => p.hideChrome);
  const themes = new Set<PageThemeMode>(htmlPages.map((p) => p.theme));
  const defaultTheme: PageThemeMode = themes.size === 1 ? [...themes][0]! : "inherit";
  const caches = new Set(summaries.map((p) => p.cacheControl));
  const defaultCache = caches.size === 1 ? [...caches][0]! : "private, no-store";

  const routes: Record<string, ProjectPageRouteOverride> = {};
  for (const p of summaries) {
    const html = isHtmlType(p.contentType);
    const override: ProjectPageRouteOverride = {};
    const expectedSpa = spa && p.route === "/index.html";
    if (p.spaFallback !== expectedSpa) override.spaFallback = p.spaFallback;
    if (html && p.hideChrome !== hideChrome) override.hideChrome = p.hideChrome;
    if (html && p.theme !== defaultTheme) override.theme = p.theme;
    if (p.cacheControl !== defaultCache) override.cacheControl = p.cacheControl;
    if (Object.keys(override).length > 0) routes[p.route] = override;
  }

  return {
    dir: pagesDirRel,
    ...(spa ? { spa: true } : {}),
    ...(hideChrome ? { hideChrome: true } : {}),
    ...(defaultTheme !== "inherit" ? { theme: defaultTheme } : {}),
    ...(defaultCache !== "private, no-store" ? { cacheControl: defaultCache } : {}),
    ...(Object.keys(routes).length > 0 ? { routes } : {}),
  };
}

async function listAllPageRecords(
  backend: ReturnType<typeof buildFlamingoBackend>,
  auth: AuthContext,
  databaseId: string,
): Promise<RecordEnvelope[]> {
  const records: RecordEnvelope[] = [];
  let cursor: string | null = null;
  do {
    const page: QueryResponse = await backend.recordsQuery(auth, {
      databaseId,
      query: {
        collection: RESERVED_PAGES_COLLECTION,
        collectionGroup: false,
        recursive: false,
        limit: MAX_QUERY_LIMIT,
        cursor,
        explain: false,
      },
    });
    records.push(...page.records);
    cursor = page.nextCursor;
  } while (cursor);
  return records;
}

async function readAssetBytes(
  env: Env,
  orgId: string,
  databaseId: string,
  assetId: string,
): Promise<Uint8Array<ArrayBuffer> | null> {
  const db = env.DATABASE_DO.getByName(doNames.database(orgId, databaseId));
  const obj = await db.assetObject({ assetId }, "read");
  const stored = await assetStore(env).get(obj.ref);
  if (!stored || !stored.body) return null;
  const buf = await new Response(stored.body).arrayBuffer();
  return new Uint8Array(buf);
}

async function uploadSyncAsset(
  env: Env,
  auth: AuthContext,
  databaseId: string,
  input: { filename: string; mimeType: string; bytes: Uint8Array<ArrayBuffer> },
): Promise<{ assetId: string; sha256: string }> {
  const db = env.DATABASE_DO.getByName(doNames.database(auth.orgId, databaseId));
  if (input.bytes.byteLength < MAX_PROXY_ASSET_BYTES) {
    const staged = await db.uploadSmallAsset(auth, input);
    return { assetId: staged.assetId, sha256: staged.sha256 };
  }
  const intent = await db.createAssetIntent(auth, {
    filename: input.filename,
    mimeType: input.mimeType,
    sizeBytes: input.bytes.byteLength,
  });
  const target = { assetId: intent.assetId };
  const object = await db.assetObject(target, "upload");
  const sha256 = await sha256Hex(input.bytes);
  await assetStore(env).put(object.ref, input.bytes, {
    contentType: input.mimeType,
    sizeBytes: input.bytes.byteLength,
  });
  await db.assetUploadStored(target, object.ref.objectKey, sha256);
  return { assetId: intent.assetId, sha256 };
}

/**
 * Snapshot a live Flamingo database into a `VirtualFile[]` matching the `flamingo pull` layout:
 * `flamingo.jsonc`, `flamingo.rules`, `pages/**`, `apis/*.jsonc`, `bindings/*.ts`.
 */
export async function loadDatabaseVirtualFiles(
  env: Env,
  auth: AuthContext,
  databaseId: string,
  scope: SyncScope,
): Promise<VirtualFile[]> {
  const origin = env.PUBLIC_ORIGIN ?? "https://flamingo.semistrict.com";
  const backend = buildFlamingoBackend(env, origin, "mcp");
  const nowSec = Math.floor(Date.now() / 1000);
  const files: VirtualFile[] = [];

  const pageRecords = await listAllPageRecords(backend, auth, databaseId);

  // Materialize every page in `flamingo:pages` under `pages/<route>`
  for (const rec of pageRecords) {
    const route = typeof rec.data.route === "string" ? rec.data.route : null;
    if (!route || !route.startsWith("/")) continue;
    const rel = route.replace(/^\/+/, "");
    if (!rel) continue;
    const mtimeSec = isoToUnixSec(rec.updatedAt, nowSec);

    if (typeof rec.data.body === "string") {
      files.push({
        path: `${DEFAULT_PAGES_DIR}/${rel}`,
        bytes: utf8(rec.data.body),
        mtimeSec,
        mode: 0o100644,
      });
    } else {
      const asset = asExpandedAsset(rec.data.asset);
      if (asset) {
        const bytes = await readAssetBytes(env, auth.orgId, databaseId, asset.$asset);
        if (bytes) {
          files.push({
            path: `${DEFAULT_PAGES_DIR}/${rel}`,
            bytes,
            mtimeSec,
            mode: 0o100644,
          });
        }
      }
    }
  }

  if (scope === "pages") {
    return files;
  }

  const [overview, rulesBundle, extensionsRes, apisRes, bindingsRes, templatesList] = await Promise.all([
    backend.orgOverview(auth),
    backend.rulesGet(auth, { databaseId }),
    backend.extensionsList(auth, { databaseId }),
    backend.apisList(auth, { databaseId }) as Promise<{ apis: LiveApiRecord[] }>,
    backend.bindingsList(auth, { databaseId }),
    backend.templatesList(auth),
  ]);

  const dbMeta = overview.databases.find((d) => d.id === databaseId);
  const templateMeta = templatesList.find((t) => t.databaseId === databaseId);

  const manifestObj: Record<string, unknown> = {
    schemaVersion: 1,
    ...(dbMeta?.name ? { name: dbMeta.name } : {}),
    rules: DEFAULT_RULES_FILENAME,
  };

  if (rulesBundle.indexes?.length) manifestObj.indexes = rulesBundle.indexes;
  if (rulesBundle.indexedFields?.length) manifestObj.indexedFields = rulesBundle.indexedFields;
  if (rulesBundle.fullTextFields?.length) manifestObj.fullTextFields = rulesBundle.fullTextFields;
  if (rulesBundle.vectorFields?.length) manifestObj.vectorFields = rulesBundle.vectorFields;

  const dbExts = extensionsRes.extensions
    .filter((e: InstalledExtensionRecord) => e.scope === "database")
    .map((e: InstalledExtensionRecord) => e.sourceUrl ?? e.id);
  if (dbExts.length > 0) manifestObj.extensions = dbExts;
  if (pageRecords.length > 0) manifestObj.pages = inferPagesManifestConfig(pageRecords, DEFAULT_PAGES_DIR);
  if (apisRes.apis.length > 0) manifestObj.apis = DEFAULT_APIS_DIR;

  const bindingFiles = bindingsRes.bindings.map((b: InstalledBinding) => ({
    binding: b,
    source: bindingSourceFile(b.name),
  }));
  if (bindingFiles.length > 0) {
    manifestObj.bindings = Object.fromEntries(
      bindingFiles.map(({ binding, source }) => [
        binding.name,
        { description: binding.description, source } satisfies ProjectBindingSpec,
      ]),
    );
  }
  if (templateMeta) {
    manifestObj.template = {
      title: templateMeta.title,
      ...(templateMeta.description ? { description: templateMeta.description } : {}),
    } satisfies DatabaseTemplateInput;
  }

  const manifestHeader = [
    "// Flamingo database project manifest (JSONC — comments and trailing commas are supported).",
    "// Synced via Flamingo SSH/rsync/scp or `npx @semistrict/flamingo sync`.",
  ].join("\n");
  files.push({
    path: PROJECT_MANIFEST_FILENAME,
    bytes: utf8(`${manifestHeader}\n${JSON.stringify(manifestObj, null, 2)}\n`),
    mtimeSec: nowSec,
    mode: 0o100644,
  });

  files.push({
    path: DEFAULT_RULES_FILENAME,
    bytes: utf8(`${canonicalizeRules(rulesBundle.rules)}\n`),
    mtimeSec: nowSec,
    mode: 0o100644,
  });

  for (const api of apisRes.apis) {
    const redacted = redactApiSecretsForDisk(api);
    const header = [
      `// Installed outside API: flamingo:apis/${api.id}`,
      "// Secret fields set to null preserve the encrypted secret already stored on the database.",
    ].join("\n");
    files.push({
      path: `${DEFAULT_APIS_DIR}/${api.id}.jsonc`,
      bytes: utf8(`${header}\n${JSON.stringify(redacted, null, 2)}\n`),
      mtimeSec: nowSec,
      mode: 0o100644,
    });
  }

  for (const { binding, source } of bindingFiles) {
    files.push({
      path: source,
      bytes: utf8(binding.source),
      mtimeSec: isoToUnixSec(binding.updatedAt, nowSec),
      mode: 0o100644,
    });
  }

  return files;
}

/**
 * Validate, checkpoint, diff, and apply changes uploaded via rsync/SFTP/SCP to `DatabaseDO`.
 * Rejects invalid manifests, Security Rules, bindings, APIs, or HTML before mutating anything.
 */
export async function commitVirtualProjectSync(
  env: Env,
  auth: AuthContext,
  databaseId: string,
  scope: SyncScope,
  opts: SyncCommitOptions,
): Promise<SyncCommitReport> {
  const origin = env.PUBLIC_ORIGIN ?? "https://flamingo.semistrict.com";
  const backend = buildFlamingoBackend(env, origin, "mcp");

  const pagesOnly =
    scope === "pages" ||
    opts.targetPrefix === DEFAULT_PAGES_DIR ||
    opts.targetPrefix.startsWith(`${DEFAULT_PAGES_DIR}/`);

  const touched = new Set<string>([...opts.writtenPaths, ...opts.deletedPaths]);
  const touchedPath = (p: string): boolean => touched.has(p);
  const touchedPrefix = (prefix: string): boolean => {
    const slash = `${prefix}/`;
    for (const p of touched) {
      if (p === prefix || p.startsWith(slash)) return true;
    }
    return false;
  };

  // 1. Parse manifest if present in project scope
  let manifest: DatabaseProjectManifest | null = null;
  let manifestName = PROJECT_MANIFEST_FILENAME;
  if (!pagesOnly) {
    const rawManifestFile = opts.files.get("flamingo.jsonc") ?? opts.files.get("flamingo.json");
    if (rawManifestFile) {
      manifestName = rawManifestFile.path;
      let raw: unknown;
      try {
        raw = parseJsonc(textDecoder.decode(rawManifestFile.bytes), manifestName);
      } catch (err) {
        throw new FlamingoError("INVALID_QUERY", err instanceof Error ? err.message : String(err));
      }
      const parsed = DatabaseProjectManifestSchema.safeParse(raw);
      if (!parsed.success) {
        const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
        throw new FlamingoError("INVALID_QUERY", `Invalid ${manifestName}: ${issues}`);
      }
      manifest = parsed.data;
    }
  }

  const manifestTouched = !pagesOnly && (touchedPath("flamingo.jsonc") || touchedPath("flamingo.json"));
  const rulesRel = (manifest?.rules ?? DEFAULT_RULES_FILENAME).replace(/^\/+/, "");
  const pagesDirRel = (manifest?.pages?.dir ?? DEFAULT_PAGES_DIR).replace(/^\/+|\/+$/g, "");
  const apisDirRel = (typeof manifest?.apis === "string" ? manifest.apis : DEFAULT_APIS_DIR).replace(/^\/+|\/+$/g, "");

  const wantRules = !pagesOnly && (manifestTouched || touchedPath(rulesRel));
  const wantExtensions = !pagesOnly && manifestTouched && manifest?.extensions !== undefined;
  const wantApis =
    !pagesOnly &&
    (touchedPrefix(apisDirRel) || (manifestTouched && manifest?.apis !== undefined));
  const wantBindings =
    !pagesOnly &&
    (touchedPrefix(DEFAULT_BINDINGS_DIR) ||
      (manifestTouched && manifest?.bindings !== undefined) ||
      Object.values(manifest?.bindings ?? {}).some((b) => touchedPath(b.source.replace(/^\/+/, ""))));
  const wantPages = pagesOnly || touchedPrefix(pagesDirRel) || (manifestTouched && manifest?.pages !== undefined);
  const wantTemplate = !pagesOnly && manifestTouched && manifest?.template !== undefined;

  // 2. Fetch live state in parallel for every affected section
  const [liveRules, liveExtensionsRes, liveApisRes, liveBindingsRes, livePages, liveTemplates] = await Promise.all([
    wantRules ? backend.rulesGet(auth, { databaseId }) : Promise.resolve(null),
    wantExtensions ? backend.extensionsList(auth, { databaseId }) : Promise.resolve(null),
    wantApis ? (backend.apisList(auth, { databaseId }) as Promise<{ apis: LiveApiRecord[] }>) : Promise.resolve(null),
    wantBindings ? backend.bindingsList(auth, { databaseId }) : Promise.resolve(null),
    wantPages ? listAllPageRecords(backend, auth, databaseId) : Promise.resolve(null),
    wantTemplate ? backend.templatesList(auth) : Promise.resolve(null),
  ]);

  let hasChanges = false;
  const summaryParts: string[] = [];

  // 2a. Rules & Indexes plan
  let rulesChanged = false;
  let desiredRulesBundle:
    | {
        rules: string;
        indexes: CompositeIndexSpec[];
        indexedFields: IndexedFieldsSpec[];
        fullTextFields: FullTextFieldsSpec[];
        vectorFields: VectorFieldsSpec[];
      }
    | undefined;

  if (wantRules && liveRules) {
    const rulesFile = opts.files.get(rulesRel);
    const nextRules = rulesFile ? textDecoder.decode(rulesFile.bytes) : liveRules.rules;
    const nextIndexes = manifest?.indexes ?? liveRules.indexes ?? [];
    const nextIndexedFields = manifest?.indexedFields ?? liveRules.indexedFields ?? [];
    const nextFullText = manifest?.fullTextFields ?? liveRules.fullTextFields ?? [];
    const nextVector = manifest?.vectorFields ?? liveRules.vectorFields ?? [];

    desiredRulesBundle = {
      rules: nextRules,
      indexes: nextIndexes,
      indexedFields: nextIndexedFields,
      fullTextFields: nextFullText,
      vectorFields: nextVector,
    };

    const sameRules = canonicalizeRules(nextRules) === canonicalizeRules(liveRules.rules);
    const sameIndexes =
      stableJson(normalizeIndexes(nextIndexes)) === stableJson(normalizeIndexes(liveRules.indexes ?? []));
    const sameIndexedFields =
      stableJson(normalizeMatchFields(nextIndexedFields)) ===
      stableJson(normalizeMatchFields(liveRules.indexedFields ?? []));
    const sameFullText =
      stableJson(normalizeFullTextFields(nextFullText)) ===
      stableJson(normalizeFullTextFields(liveRules.fullTextFields ?? []));
    const sameVector =
      stableJson(normalizeVectorFields(nextVector)) ===
      stableJson(normalizeVectorFields(liveRules.vectorFields ?? []));

    rulesChanged = !(sameRules && sameIndexes && sameIndexedFields && sameFullText && sameVector);
    if (rulesChanged) {
      const plan: RulesPlanResult = await backend.rulesPlan(auth, { databaseId, bundle: desiredRulesBundle });
      if (!plan.valid) {
        const msg = plan.diagnostics
          .map((d) => (d.line ? `line ${d.line}:${d.column ?? 1}: ${d.message}` : d.message))
          .join("; ");
        throw new FlamingoError("INVALID_RULES", `Rules validation failed: ${msg}`);
      }
      hasChanges = true;
      summaryParts.push("rules: updated");
    }
  }

  // 2b. Extensions plan
  const extensionsToInstall: string[] = [];
  const extensionsToRemove: string[] = [];
  if (wantExtensions && liveExtensionsRes && manifest?.extensions) {
    const desired = manifest.extensions;
    const liveDbExts = liveExtensionsRes.extensions.filter((e: InstalledExtensionRecord) => e.scope === "database");
    const liveIds = new Set(liveExtensionsRes.extensions.map((e: InstalledExtensionRecord) => e.id));
    const liveSources = new Set(
      liveExtensionsRes.extensions
        .map((e: InstalledExtensionRecord) => e.sourceUrl)
        .filter((s): s is string => typeof s === "string"),
    );
    for (const src of desired) {
      if (!liveIds.has(src) && !liveSources.has(src)) extensionsToInstall.push(src);
    }
    if (opts.prune) {
      const desiredSet = new Set(desired);
      for (const live of liveDbExts) {
        if (!desiredSet.has(live.id) && (!live.sourceUrl || !desiredSet.has(live.sourceUrl))) {
          extensionsToRemove.push(live.id);
        }
      }
    }
    if (extensionsToInstall.length > 0 || extensionsToRemove.length > 0) {
      hasChanges = true;
      summaryParts.push(`extensions: +${extensionsToInstall.length}/-${extensionsToRemove.length}`);
    }
  }

  // 2c. APIs plan
  const apisToInstall: Array<{ id: string; api: PageApi }> = [];
  const apisToRemove: string[] = [];
  if (wantApis && liveApisRes) {
    const desiredApis: Record<string, ProjectApiSpec> = {};
    if (manifest && typeof manifest.apis === "object" && manifest.apis !== null) {
      Object.assign(desiredApis, manifest.apis);
    } else {
      const prefix = `${apisDirRel}/`;
      for (const [path, file] of opts.files) {
        if (!path.startsWith(prefix)) continue;
        const name = path.slice(prefix.length);
        if (name.includes("/") || name.startsWith(".")) continue;
        const lower = name.toLowerCase();
        const ext = lower.endsWith(".jsonc") ? ".jsonc" : lower.endsWith(".json") ? ".json" : "";
        if (!ext) continue;
        const id = name.slice(0, -ext.length);
        if (!id) continue;
        const raw = parseJsonc(textDecoder.decode(file.bytes), path);
        const checked = ProjectApiSpecSchema.safeParse(raw);
        if (!checked.success) {
          const issues = checked.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
          throw new FlamingoError("INVALID_QUERY", `Invalid API spec '${path}': ${issues}`);
        }
        desiredApis[id] = checked.data;
      }
    }

    const liveById = new Map<string, LiveApiRecord>(liveApisRes.apis.map((a) => [a.id, a]));
    for (const [id, spec] of Object.entries(desiredApis).sort(([a], [b]) => a.localeCompare(b))) {
      const existing = liveById.get(id);
      const resolved = resolveApiForInstall(id, spec, existing);
      const unchanged =
        !resolved.hasSecretWrite &&
        existing !== undefined &&
        stableJson(normalizeApiForComparison(resolved.api as unknown as LiveApiRecord)) ===
          stableJson(normalizeApiForComparison(existing));
      if (!unchanged) {
        apisToInstall.push({ id, api: resolved.api });
      }
    }

    for (const liveId of [...liveById.keys()].sort()) {
      const wasExplicitlyDeleted =
        opts.deletedPaths.has(`${apisDirRel}/${liveId}.jsonc`) ||
        opts.deletedPaths.has(`${apisDirRel}/${liveId}.json`);
      if (!(liveId in desiredApis) && (opts.prune || wasExplicitlyDeleted)) {
        apisToRemove.push(liveId);
      }
    }

    if (apisToInstall.length > 0 || apisToRemove.length > 0) {
      hasChanges = true;
      summaryParts.push(`apis: ${apisToInstall.length} updated, ${apisToRemove.length} removed`);
    }
  }

  // 2d. Bindings plan
  const bindingsToInstall: Array<{ name: string; binding: BindingDefinition }> = [];
  const bindingsToRemove: string[] = [];
  if (wantBindings && liveBindingsRes) {
    const liveByName = new Map<string, InstalledBinding>(liveBindingsRes.bindings.map((b) => [b.name, b]));
    const desiredBindings = new Map<string, BindingDefinition>();

    if (manifest?.bindings) {
      for (const [name, spec] of Object.entries(manifest.bindings)) {
        const srcPath = spec.source.replace(/^\/+/, "");
        const file = opts.files.get(srcPath);
        if (!file) {
          throw new FlamingoError("NOT_FOUND", `Binding '${name}' source file '${spec.source}' not found in sync tree.`);
        }
        desiredBindings.set(name, parseBindingDefinition(name, {
          description: spec.description,
          source: textDecoder.decode(file.bytes),
        }));
      }
    } else {
      // No manifest uploaded (e.g. direct `scp bindings/foo.ts`): match live bindings by source filename
      for (const live of liveBindingsRes.bindings) {
        const srcPath = bindingSourceFile(live.name);
        const file = opts.files.get(srcPath);
        if (file) {
          desiredBindings.set(live.name, parseBindingDefinition(live.name, {
            description: live.description,
            source: textDecoder.decode(file.bytes),
          }));
        }
      }
    }

    for (const [name, desired] of [...desiredBindings.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      const live = liveByName.get(name);
      if (!live || live.description !== desired.description || live.source !== desired.source) {
        bindingsToInstall.push({ name, binding: desired });
      }
    }

    for (const live of liveBindingsRes.bindings) {
      const srcPath = bindingSourceFile(live.name);
      if (!desiredBindings.has(live.name) && (opts.prune || opts.deletedPaths.has(srcPath))) {
        bindingsToRemove.push(live.name);
      }
    }

    if (bindingsToInstall.length > 0 || bindingsToRemove.length > 0) {
      hasChanges = true;
      summaryParts.push(`bindings: ${bindingsToInstall.length} updated, ${bindingsToRemove.length} removed`);
    }
  }

  // 2e. Pages plan
  interface PlannedPage {
    id: string;
    route: string;
    contentType: string;
    cacheControl: string;
    spaFallback: boolean;
    hideChrome: boolean;
    theme: PageThemeMode;
    inline: boolean;
    body?: string;
    bytes: Uint8Array<ArrayBuffer>;
    sha256: string;
  }
  const pagesToWrite: PlannedPage[] = [];
  const pagesToDelete: Array<{ id: string; route: string }> = [];
  let pagesUnchanged = 0;

  if (wantPages && livePages) {
    const existingById = new Map<string, RecordEnvelope>(livePages.map((r) => [r.id, r]));
    const pagesPrefix = `${pagesDirRel}/`;
    const pagesCfg = manifest?.pages;
    const defaultCacheControl = pagesCfg?.cacheControl ?? "private, no-store";
    const ignoreHtmlErrors = pagesCfg?.lint === false;

    const presentIds = new Set<string>();
    const lintErrors: Array<{ route: string; summary: string }> = [];

    const pageFiles = [...opts.files.values()]
      .filter((f) => f.path.startsWith(pagesPrefix))
      .sort((a, b) => a.path.localeCompare(b.path));

    for (const file of pageFiles) {
      const rel = file.path.slice(pagesPrefix.length);
      if (!rel || rel.split("/").some((s) => s.startsWith("."))) continue;
      const route = `/${rel}`;
      const id = await pageIdForRoute(route);
      presentIds.add(id);

      const mime = inferMime(file.path);
      const override = pagesCfg?.routes?.[route];
      const contentType = override?.contentType ?? mime.type;
      const cacheControl = override?.cacheControl ?? defaultCacheControl;
      const html = isHtmlType(contentType);
      const inline = !pagesCfg?.alwaysAsset && mime.text && file.bytes.byteLength <= INLINE_TEXT_MAX_BYTES;
      const body = inline ? textDecoder.decode(file.bytes) : undefined;
      const sha256 = await sha256Hex(file.bytes);
      const spaFallback = override?.spaFallback ?? Boolean(pagesCfg?.spa && route === "/index.html");
      const hideChrome = override?.hideChrome ?? Boolean(pagesCfg?.hideChrome && html);
      const theme: PageThemeMode = override?.theme ?? (html ? (pagesCfg?.theme ?? "inherit") : "inherit");

      const existing = existingById.get(id);
      const data = existing?.data;
      const existingTheme: PageThemeMode =
        data?.theme === "flamingo" || data?.theme === "none" ? data.theme : "inherit";
      const existingAsset = asExpandedAsset(data?.asset);
      const sameContent = inline
        ? typeof data?.body === "string" && data.body === body && data.asset === undefined
        : Boolean(existingAsset && existingAsset.sha256 === sha256 && data?.body === undefined);
      const unchanged =
        Boolean(data) &&
        data!.route === route &&
        data!.contentType === contentType &&
        data!.cacheControl === cacheControl &&
        Boolean(data!.spaFallback) === spaFallback &&
        Boolean(data!.hideChrome) === hideChrome &&
        existingTheme === theme &&
        sameContent;

      if (unchanged) {
        pagesUnchanged += 1;
        continue;
      }

      if (!ignoreHtmlErrors && isHtmlPage({ contentType, route })) {
        const lint = lintPageHtml(body ?? textDecoder.decode(file.bytes));
        if (!lint.valid) {
          lintErrors.push({ route, summary: formatHtmlLintSummary(lint.errors, route) });
        }
      }

      pagesToWrite.push({
        id,
        route,
        contentType,
        cacheControl,
        spaFallback,
        hideChrome,
        theme,
        inline,
        body,
        bytes: file.bytes,
        sha256,
      });
    }

    if (lintErrors.length > 0) {
      throw new FlamingoError(
        "INVALID_QUERY",
        `HTML validation failed:\n${lintErrors.map((e) => e.summary).join("\n")}`,
        { hint: "Fix the HTML lint errors above, or set pages.lint: false in flamingo.jsonc to override." },
      );
    }

    for (const [id, rec] of existingById) {
      if (presentIds.has(id)) continue;
      const route = typeof rec.data.route === "string" ? rec.data.route : `/${id}`;
      const expectedPath = `${pagesDirRel}${route}`;
      if (opts.prune || opts.deletedPaths.has(expectedPath)) {
        pagesToDelete.push({ id, route });
      }
    }

    if (pagesToWrite.length > 0 || pagesToDelete.length > 0) {
      hasChanges = true;
      summaryParts.push(
        `pages: ${pagesToWrite.length} updated, ${pagesUnchanged} unchanged, ${pagesToDelete.length} pruned`,
      );
    }
  }

  // 2f. Template plan
  let templateChanged = false;
  if (wantTemplate && liveTemplates && manifest) {
    const current = liveTemplates.find((t: DatabaseTemplateInfo) => t.databaseId === databaseId) ?? null;
    const desired = manifest.template ?? null;
    if (desired === null) {
      templateChanged = current !== null;
    } else {
      templateChanged =
        current === null ||
        current.title !== desired.title ||
        (current.description ?? "") !== (desired.description ?? "");
    }
    if (templateChanged) {
      hasChanges = true;
      summaryParts.push(desired ? "template: updated" : "template: cleared");
    }
  }

  if (!hasChanges) {
    return { changed: false, summary: `Flamingo ${opts.dryRun ? "dry-run" : "sync"}: already up to date (no changes).` };
  }

  if (opts.dryRun) {
    return {
      changed: true,
      summary: `Flamingo dry-run (${databaseId}): would apply ${summaryParts.join("; ")}.`,
    };
  }

  // 3. Automatic safety checkpoint before mutating
  const checkpoint = await backend.databaseCheckpoint(auth, {
    databaseId,
    label: `sync (${opts.protocol})`,
  });

  // 4. Apply changes in safe dependency order
  if (wantRules && desiredRulesBundle && rulesChanged) {
    await backend.rulesApply(auth, { databaseId, bundle: desiredRulesBundle });
  }

  for (const source of extensionsToInstall) {
    await backend.extensionsInstall(auth, { databaseId, scope: "database", source });
  }
  for (const extensionId of extensionsToRemove) {
    await backend.extensionsRemove(auth, { databaseId, scope: "database", extensionId });
  }

  for (const item of apisToInstall) {
    await backend.apisInstall(auth, { databaseId, id: item.id, api: item.api });
  }
  for (const id of apisToRemove) {
    await backend.apisRemove(auth, { databaseId, id });
  }

  for (const item of bindingsToInstall) {
    await backend.bindingsInstall(auth, { databaseId, name: item.name, binding: item.binding });
  }
  for (const name of bindingsToRemove) {
    await backend.bindingsRemove(auth, { databaseId, name });
  }

  if (pagesToWrite.length > 0 || pagesToDelete.length > 0) {
    const existingIds = new Set((livePages ?? []).map((r) => r.id));
    const operations: BatchOperation[] = [];

    for (const item of pagesToWrite) {
      let assetId: string | undefined;
      if (!item.inline) {
        const uploaded = await uploadSyncAsset(env, auth, databaseId, {
          filename: item.route.replace(/^\/+/, ""),
          mimeType: item.contentType,
          bytes: item.bytes,
        });
        assetId = uploaded.assetId;
      }

      const data: Record<string, unknown> = {
        route: item.route,
        contentType: item.contentType,
        cacheControl: item.cacheControl,
        spaFallback: item.spaFallback,
        hideChrome: item.hideChrome,
        theme: item.theme,
        ...(item.inline ? { body: item.body } : { asset: { $asset: assetId } }),
      };

      if (existingIds.has(item.id)) {
        operations.push({
          op: "update",
          path: `${RESERVED_PAGES_COLLECTION}/${item.id}`,
          data: {
            ...data,
            ...(item.inline ? { asset: { $unset: true } } : { body: { $unset: true } }),
          },
        });
      } else {
        operations.push({
          op: "create",
          collection: RESERVED_PAGES_COLLECTION,
          id: item.id,
          data,
        });
      }
    }

    for (const stale of pagesToDelete) {
      operations.push({
        op: "delete",
        path: `${RESERVED_PAGES_COLLECTION}/${stale.id}`,
      });
    }

    const ignoreHtmlErrors = manifest?.pages?.lint === false;
    for (let i = 0; i < operations.length; i += MAX_BATCH_OPS) {
      await backend.recordsMutate(auth, {
        databaseId,
        operations: operations.slice(i, i + MAX_BATCH_OPS),
        ignoreHtmlErrors,
      });
    }
  }

  if (wantTemplate && templateChanged && manifest) {
    await backend.databaseTemplateSet(auth, {
      databaseId,
      template: manifest.template ?? null,
    });
  }

  return {
    changed: true,
    summary: `Flamingo synced ${databaseId} (checkpoint ${checkpoint.checkpointId}): ${summaryParts.join("; ")}.`,
  };
}
