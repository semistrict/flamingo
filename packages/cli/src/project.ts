import { watch as fsWatch } from "node:fs";
import { access, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import {
  formatHtmlLintSummary,
  isHtmlPage,
  lintPageHtml,
  parseRules,
  prepareRulesBundle,
  printRules,
} from "@flamingo/core";
import {
  DatabaseProjectManifestSchema,
  DEFAULT_APIS_DIR,
  DEFAULT_BINDINGS_DIR,
  bindingSourceFile,
  DEFAULT_PAGES_DIR,
  DEFAULT_RULES_FILENAME,
  DEFAULT_SEED_FILENAMES,
  FlamingoError,
  isSecretEnvRef,
  isSecretRef,
  isSecretWrite,
  MAX_BATCH_OPS,
  MAX_DOCUMENT_BYTES,
  PageApiSchema,
  parseBindingDefinition,
  parseCollectionPath,
  parseDocumentPath,
  parseJsonc,
  PROJECT_MANIFEST_FILENAME,
  PROJECT_MANIFEST_FILENAMES,
  ProjectApiSpecSchema,
  ProjectSeedFileSchema,
  type ActiveRulesBundle,
  type BatchOperation,
  type BindingDefinition,
  type CompositeIndexSpec,
  type DatabaseProjectManifest,
  type DatabaseTemplateInfo,
  type DatabaseTemplateInput,
  type FullTextFieldsSpec,
  type InstalledBinding,
  type InstalledExtensionRecord,
  type PageApi,
  type PageThemeMode,
  type ProjectApiSpec,
  type ProjectBindingSpec,
  type ProjectPageRouteOverride,
  type ProjectPagesConfig,
  type ProjectSeedDocument,
  type SecretRef,
  type IndexedFieldsSpec,
  type VectorFieldsSpec,
} from "@flamingo/protocol";
import type { FlamingoConnection } from "./connection.ts";
import {
  collectSiteFiles,
  listPages,
  pullPagesDirectory,
  pushPagesDirectory,
  type PageSummary,
  type PushPagesResult,
} from "./pages.ts";
import { assertPlanValid } from "./rules.ts";

export type SyncSection = "rules" | "extensions" | "apis" | "bindings" | "pages" | "template" | "seed";
export const ALL_SYNC_SECTIONS: readonly SyncSection[] = ["rules", "extensions", "apis", "bindings", "pages", "template", "seed"];

export interface LoadedProject {
  dir: string;
  manifestPath: string;
  manifest: DatabaseProjectManifest;
  rulesPath?: string;
  rulesSource?: string;
  pagesDir?: string;
  apis: Record<string, ProjectApiSpec>;
  apisDir?: string;
  /** Stored bindings by name, their files read and checked. */
  bindings: Record<string, BindingDefinition>;
  seedPath?: string;
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

function resolveProjectPath(projectDir: string, rel: string, label: string): string {
  const root = resolve(projectDir);
  const abs = resolve(root, rel);
  if (abs !== root && !abs.startsWith(`${root}${sep}`)) {
    throw new FlamingoError("INVALID_QUERY", `${label} path '${rel}' escapes project directory '${projectDir}'.`);
  }
  return abs;
}

/** Locate `flamingo.jsonc` (or `flamingo.json`) in `dir`. */
export async function findManifestPath(dir: string): Promise<string | undefined> {
  const root = resolve(dir);
  for (const name of PROJECT_MANIFEST_FILENAMES) {
    const candidate = join(root, name);
    if (await fileExists(candidate)) return candidate;
  }
  return undefined;
}

/** Load and validate an on-disk Flamingo database project directory. */
export async function loadProject(dir: string): Promise<LoadedProject> {
  const root = resolve(dir);
  const manifestPath = await findManifestPath(root);
  if (!manifestPath) {
    throw new FlamingoError(
      "NOT_FOUND",
      `No ${PROJECT_MANIFEST_FILENAME} (or flamingo.json) found in '${root}'.`,
      { hint: "Run 'npx @semistrict/flamingo init' to scaffold a project or 'npx @semistrict/flamingo pull' to download a live database." },
    );
  }

  let rawManifest: unknown;
  try {
    rawManifest = parseJsonc(await readFile(manifestPath, "utf8"), basename(manifestPath));
  } catch (err) {
    throw new FlamingoError("INVALID_QUERY", err instanceof Error ? err.message : String(err));
  }

  const parsed = DatabaseProjectManifestSchema.safeParse(rawManifest);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
    throw new FlamingoError("INVALID_QUERY", `Invalid ${basename(manifestPath)}: ${issues}`);
  }
  const manifest = parsed.data;

  // 1. Rules file (explicit or auto-detected `flamingo.rules`)
  let rulesPath: string | undefined;
  let rulesSource: string | undefined;
  if (manifest.rules !== undefined) {
    rulesPath = resolveProjectPath(root, manifest.rules, "rules");
    if (!(await fileExists(rulesPath))) {
      throw new FlamingoError("NOT_FOUND", `Rules file '${manifest.rules}' not found at '${rulesPath}'.`);
    }
    rulesSource = await readFile(rulesPath, "utf8");
  } else {
    const candidate = join(root, DEFAULT_RULES_FILENAME);
    if (await fileExists(candidate)) {
      rulesPath = candidate;
      rulesSource = await readFile(candidate, "utf8");
    }
  }

  // 2. Pages directory (explicit `pages.dir` or auto-detected `pages/`)
  let pagesDir: string | undefined;
  if (manifest.pages?.dir !== undefined) {
    pagesDir = resolveProjectPath(root, manifest.pages.dir, "pages.dir");
    if (!(await isDirectory(pagesDir))) {
      throw new FlamingoError("NOT_FOUND", `Pages directory '${manifest.pages.dir}' not found at '${pagesDir}'.`);
    }
  } else {
    const candidate = join(root, DEFAULT_PAGES_DIR);
    if (await isDirectory(candidate)) {
      pagesDir = candidate;
    } else if (manifest.pages) {
      throw new FlamingoError(
        "NOT_FOUND",
        `Manifest configures 'pages' but directory '${DEFAULT_PAGES_DIR}/' does not exist. Set pages.dir or create '${DEFAULT_PAGES_DIR}/'.`,
      );
    }
  }

  // 3. APIs (inline map OR directory path OR auto-detected `apis/`)
  const apis: Record<string, ProjectApiSpec> = {};
  let apisDir: string | undefined;
  if (typeof manifest.apis === "object" && manifest.apis !== null) {
    for (const [id, spec] of Object.entries(manifest.apis)) {
      apis[id] = spec;
    }
  } else {
    const dirRel = typeof manifest.apis === "string" ? manifest.apis : DEFAULT_APIS_DIR;
    const candidate = resolveProjectPath(root, dirRel, "apis");
    if (await isDirectory(candidate)) {
      apisDir = candidate;
      const entries = await readdir(candidate, { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (!entry.isFile() || entry.name.startsWith(".")) continue;
        const ext = extname(entry.name).toLowerCase();
        if (ext !== ".jsonc" && ext !== ".json") continue;
        const id = entry.name.slice(0, -ext.length);
        if (!id) continue;
        const abs = join(candidate, entry.name);
        let rawApi: unknown;
        try {
          rawApi = parseJsonc(await readFile(abs, "utf8"), relative(root, abs));
        } catch (err) {
          throw new FlamingoError("INVALID_QUERY", err instanceof Error ? err.message : String(err));
        }
        const checked = ProjectApiSpecSchema.safeParse(rawApi);
        if (!checked.success) {
          const issues = checked.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
          throw new FlamingoError("INVALID_QUERY", `Invalid API spec '${relative(root, abs)}': ${issues}`);
        }
        if (id in apis) {
          throw new FlamingoError("INVALID_QUERY", `Duplicate API id '${id}' in '${dirRel}/' (both .jsonc and .json exist).`);
        }
        apis[id] = checked.data;
      }
    } else if (typeof manifest.apis === "string") {
      throw new FlamingoError("NOT_FOUND", `APIs directory '${manifest.apis}' not found at '${candidate}'.`);
    }
  }

  // 4. Stored bindings (inline descriptions, module files)
  const bindings: Record<string, BindingDefinition> = {};
  for (const [name, spec] of Object.entries(manifest.bindings ?? {})) {
    const abs = resolveProjectPath(root, spec.source, `bindings.${name}.source`);
    if (!(await fileExists(abs))) {
      throw new FlamingoError("NOT_FOUND", `Binding '${name}' source file '${spec.source}' not found at '${abs}'.`);
    }
    bindings[name] = parseBindingDefinition(name, { description: spec.description, source: await readFile(abs, "utf8") });
  }

  // 5. Optional seed file path
  let seedPath: string | undefined;
  if (manifest.seed !== undefined) {
    seedPath = resolveProjectPath(root, manifest.seed, "seed");
    if (!(await fileExists(seedPath))) {
      throw new FlamingoError("NOT_FOUND", `Seed file '${manifest.seed}' not found at '${seedPath}'.`);
    }
  } else {
    for (const candidateName of DEFAULT_SEED_FILENAMES) {
      const candidate = join(root, candidateName);
      if (await fileExists(candidate)) {
        seedPath = candidate;
        break;
      }
    }
  }

  return {
    dir: root,
    manifestPath,
    manifest,
    rulesPath,
    rulesSource,
    pagesDir,
    apis,
    apisDir,
    bindings,
    seedPath,
  };
}

async function loadSeedDocuments(seedPath: string): Promise<ProjectSeedDocument[]> {
  let raw: unknown;
  try {
    raw = parseJsonc(await readFile(seedPath, "utf8"), basename(seedPath));
  } catch (err) {
    throw new FlamingoError("INVALID_QUERY", err instanceof Error ? err.message : String(err));
  }
  const parsed = ProjectSeedFileSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
    throw new FlamingoError("INVALID_QUERY", `Invalid seed file '${basename(seedPath)}': ${issues}`);
  }
  const docs = Array.isArray(parsed.data) ? parsed.data : parsed.data.documents;
  const encoder = new TextEncoder();
  for (let i = 0; i < docs.length; i++) {
    const doc = docs[i]!;
    try {
      parseCollectionPath(doc.collection);
      if (doc.id !== undefined) {
        parseDocumentPath(`${doc.collection}/${doc.id}`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new FlamingoError(
        "INVALID_QUERY",
        `Invalid seed document #${i + 1} in '${basename(seedPath)}': ${msg}`,
      );
    }
    const bytes = encoder.encode(JSON.stringify(doc.data)).byteLength;
    if (bytes > MAX_DOCUMENT_BYTES) {
      throw new FlamingoError(
        "DOCUMENT_TOO_LARGE",
        `Seed document #${i + 1} (${doc.collection}${doc.id ? `/${doc.id}` : ""}) exceeds 1 MiB limit.`,
      );
    }
  }
  return docs;
}

export interface OfflineProjectValidationResult {
  projectDir: string;
  manifestPath: string;
  databaseId: null;
  dryRun: true;
  offline: true;
  valid: true;
  hasChanges: boolean;
  wouldCreateDatabase?: boolean;
  rules?: { valid: true; indexesCount: number };
  extensions?: { count: number; items: string[] };
  apis?: { count: number; ids: string[]; unsetSecrets: string[] };
  bindings?: { count: number; names: string[] };
  pages?: { count: number; routes: string[] };
  template?: { configured: boolean };
  seed?: { total: number };
}

/**
 * Validate a project directory completely offline (manifest, rules + indexes, APIs, bindings, HTML
 * pages, and seed document paths/IDs) before creating a database or during `sync --dry-run` with no DB.
 */
export async function validateProjectOffline(
  dir: string,
  options: {
    seed?: boolean;
    ignoreHtmlErrors?: boolean;
    only?: readonly SyncSection[];
    env?: Record<string, string | undefined>;
    wouldCreateDatabase?: boolean;
  } = {},
): Promise<OfflineProjectValidationResult> {
  const project = await loadProject(dir);
  const { manifest } = project;
  const env = options.env ?? process.env;

  const wantRules =
    sectionEnabled(options.only, "rules") &&
    (project.rulesSource !== undefined ||
      manifest.indexes !== undefined ||
      manifest.indexedFields !== undefined ||
      manifest.fullTextFields !== undefined ||
      manifest.vectorFields !== undefined);
  const wantExtensions = sectionEnabled(options.only, "extensions") && manifest.extensions !== undefined;
  const wantApis =
    sectionEnabled(options.only, "apis") &&
    (Object.keys(project.apis).length > 0 || manifest.apis !== undefined || project.apisDir !== undefined);
  const wantBindings = sectionEnabled(options.only, "bindings") && manifest.bindings !== undefined;
  const wantPages = sectionEnabled(options.only, "pages") && project.pagesDir !== undefined;
  const wantTemplate = sectionEnabled(options.only, "template") && manifest.template !== undefined;
  const wantSeed =
    sectionEnabled(options.only, "seed") && (options.seed === true || (options.seed === undefined && project.seedPath !== undefined));

  let rulesOut: OfflineProjectValidationResult["rules"];
  if (wantRules && project.rulesSource !== undefined) {
    const prepared = prepareRulesBundle({
      rules: project.rulesSource,
      indexes: manifest.indexes ?? [],
      indexedFields: manifest.indexedFields ?? [],
      fullTextFields: manifest.fullTextFields ?? [],
      vectorFields: manifest.vectorFields ?? [],
    });
    if (!prepared.ok) {
      const msg = prepared.diagnostics
        .map((d) => (d.line ? `line ${d.line}:${d.column ?? 1}: ${d.message}` : d.message))
        .join("; ");
      throw new FlamingoError("INVALID_RULES", `Rules failed to compile: ${msg}`, {
        details: { diagnostics: prepared.diagnostics },
      });
    }
    rulesOut = { valid: true, indexesCount: prepared.bundle.indexes.length };
  }

  let apisOut: OfflineProjectValidationResult["apis"];
  if (wantApis) {
    const ids = Object.keys(project.apis).sort();
    const unsetSecrets: string[] = [];
    for (const id of ids) {
      const resolved = resolveApiForInstall(id, project.apis[id]!, undefined, env);
      unsetSecrets.push(...resolved.unsetSecrets);
    }
    apisOut = { count: ids.length, ids, unsetSecrets };
  }

  // loadProject already read and checked every binding; whether its module loads is the server's call.
  const bindingsOut: OfflineProjectValidationResult["bindings"] = wantBindings
    ? { count: Object.keys(project.bindings).length, names: Object.keys(project.bindings).sort() }
    : undefined;

  let pagesOut: OfflineProjectValidationResult["pages"];
  if (wantPages && project.pagesDir) {
    const files = await collectSiteFiles(project.pagesDir, manifest.pages?.ignore ?? []);
    const ignoreHtml = options.ignoreHtmlErrors === true || manifest.pages?.lint === false;
    const decoder = new TextDecoder();
    if (!ignoreHtml) {
      for (const file of files) {
        const override = manifest.pages?.routes?.[file.route];
        const contentType = override?.contentType ?? file.contentType;
        if (isHtmlPage({ contentType, route: file.route })) {
          const lint = lintPageHtml(decoder.decode(file.bytes));
          if (!lint.valid) {
            throw new FlamingoError(
              "INVALID_QUERY",
              `HTML validation failed:\n${formatHtmlLintSummary(lint.errors, file.route)}`,
              {
                details: { route: file.route, errors: lint.errors, warnings: lint.warnings },
                hint: "Fix the HTML lint errors above, or pass --no-lint to override.",
              },
            );
          }
        }
      }
    }
    pagesOut = { count: files.length, routes: files.map((f) => f.route) };
  }

  let seedOut: OfflineProjectValidationResult["seed"];
  if (wantSeed) {
    if (!project.seedPath) {
      throw new FlamingoError(
        "NOT_FOUND",
        `--seed was passed but no seed file (seed.jsonc / seed.json) was found in '${project.dir}'.`,
      );
    }
    const docs = await loadSeedDocuments(project.seedPath);
    seedOut = { total: docs.length };
  }

  const hasChanges = Boolean(
    rulesOut ||
      (wantExtensions && (manifest.extensions?.length ?? 0) > 0) ||
      (apisOut && apisOut.count > 0) ||
      (bindingsOut && bindingsOut.count > 0) ||
      (pagesOut && pagesOut.count > 0) ||
      wantTemplate ||
      (seedOut && seedOut.total > 0),
  );

  return {
    projectDir: project.dir,
    manifestPath: project.manifestPath,
    databaseId: null,
    dryRun: true,
    offline: true,
    valid: true,
    hasChanges,
    ...(options.wouldCreateDatabase ? { wouldCreateDatabase: true } : {}),
    ...(rulesOut ? { rules: rulesOut } : {}),
    ...(wantExtensions ? { extensions: { count: manifest.extensions?.length ?? 0, items: manifest.extensions ?? [] } } : {}),
    ...(apisOut ? { apis: apisOut } : {}),
    ...(bindingsOut ? { bindings: bindingsOut } : {}),
    ...(pagesOut ? { pages: pagesOut } : {}),
    ...(wantTemplate ? { template: { configured: manifest.template !== null } } : {}),
    ...(seedOut ? { seed: seedOut } : {}),
  };
}

/* ----------------------------- Canonical Comparisons ----------------------------- */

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

/** Full-text entries, compared as the database stores them. */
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

/** Resolve a single API credential field against env vars and any existing stored secret on the live DB. */
function resolveApiCredentialField(
  localValue: unknown,
  existingValue: unknown,
  fieldPath: string,
  env: Record<string, string | undefined>,
  notes: { hasSecretWrite: boolean; preserved: string[]; unset: string[] },
): unknown {
  if (localValue === null || localValue === undefined) {
    if (isSecretRef(existingValue)) {
      notes.preserved.push(fieldPath);
      return existingValue;
    }
    notes.unset.push(fieldPath);
    return null;
  }
  if (isSecretEnvRef(localValue)) {
    const envVal = env[localValue.$secretEnv];
    if (envVal !== undefined && envVal.length > 0) {
      notes.hasSecretWrite = true;
      return { $secret: envVal };
    }
    if (isSecretRef(existingValue)) {
      notes.preserved.push(`${fieldPath} ($secretEnv:${localValue.$secretEnv} unset locally; kept server secret)`);
      return existingValue;
    }
    throw new FlamingoError(
      "INVALID_QUERY",
      `Environment variable '${localValue.$secretEnv}' required by '${fieldPath}' is not set.`,
      { hint: `Export ${localValue.$secretEnv} before syncing, or use null to configure it later with secrets_request.` },
    );
  }
  if (isSecretWrite(localValue)) {
    notes.hasSecretWrite = true;
    return localValue;
  }
  if (isSecretRef(localValue)) {
    if (isSecretRef(existingValue)) {
      notes.preserved.push(fieldPath);
      return existingValue;
    }
    throw new FlamingoError(
      "INVALID_QUERY",
      `Field '${fieldPath}' references an existing secret, but no secret is currently stored on the database.`,
    );
  }
  return localValue;
}

function resolveApiForInstall(
  id: string,
  spec: ProjectApiSpec,
  existing: LiveApiRecord | undefined,
  env: Record<string, string | undefined>,
): { api: PageApi; hasSecretWrite: boolean; preservedSecrets: string[]; unsetSecrets: string[] } {
  const notes = { hasSecretWrite: false, preserved: [] as string[], unset: [] as string[] };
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
      headers[k] = resolveApiCredentialField(v, existingHeaders[k], `${id}.auth.headers.${k}`, env, notes);
    }
    const query: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(spec.auth.query)) {
      query[k] = resolveApiCredentialField(v, existingQuery[k], `${id}.auth.query.${k}`, env, notes);
    }
    resolvedAuth = { type: "headers", headers, query };
  } else {
    const existingSecret = existingAuth.type === "oauth2" ? existingAuth.clientSecret : undefined;
    const clientSecret = resolveApiCredentialField(
      spec.auth.clientSecret,
      existingSecret,
      `${id}.auth.clientSecret`,
      env,
      notes,
    );
    resolvedAuth = {
      ...spec.auth,
      clientSecret,
    };
  }

  const candidate = {
    ...(spec.name !== undefined ? { name: spec.name } : {}),
    ...(spec.description !== undefined ? { description: spec.description } : {}),
    hosts: spec.hosts,
    paths: spec.paths,
    methods: spec.methods,
    auth: resolvedAuth,
  };
  const api = PageApiSchema.parse(candidate);
  return {
    api,
    hasSecretWrite: notes.hasSecretWrite,
    preservedSecrets: notes.preserved,
    unsetSecrets: notes.unset,
  };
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

/** Whether an installed binding already is `desired`. */
function sameBinding(desired: BindingDefinition, live: InstalledBinding): boolean {
  return desired.description === live.description && desired.source === live.source;
}

/* ----------------------------- Sync & Diff ----------------------------- */

export interface SyncProjectOptions {
  dryRun?: boolean;
  prune?: boolean;
  force?: boolean;
  seed?: boolean;
  noCheckpoint?: boolean;
  ignoreHtmlErrors?: boolean;
  isNewDatabase?: boolean;
  only?: readonly SyncSection[];
  env?: Record<string, string | undefined>;
  fetch?: typeof globalThis.fetch;
}

export interface SyncProjectResult {
  projectDir: string;
  manifestPath: string;
  databaseId: string;
  dryRun: boolean;
  hasChanges: boolean;
  checkpointId?: string;
  rules?: {
    changed: boolean;
    applied: boolean;
    version?: number;
    indexesCount: number;
  };
  extensions?: {
    changed: boolean;
    applied: boolean;
    installed: string[];
    unchanged: string[];
    removed: string[];
  };
  apis?: {
    installed: string[];
    unchanged: string[];
    removed: string[];
    preservedSecrets: string[];
    unsetSecrets: string[];
  };
  bindings?: {
    installed: string[];
    unchanged: string[];
    removed: string[];
  };
  pages?: PushPagesResult;
  template?: {
    changed: boolean;
    applied: boolean;
    template: DatabaseTemplateInfo | null;
  };
  seed?: {
    created: number;
    skipped: number;
    total: number;
  };
}

function sectionEnabled(only: readonly SyncSection[] | undefined, section: SyncSection): boolean {
  if (!only || only.length === 0) return true;
  return only.includes(section);
}

/** Diff or sync an on-disk Flamingo project directory against a live database. */
export async function syncProject(
  connection: FlamingoConnection,
  databaseId: string,
  dir: string,
  options: SyncProjectOptions = {},
): Promise<SyncProjectResult> {
  const project = await loadProject(dir);
  const { manifest } = project;
  const dryRun = Boolean(options.dryRun);
  const prune = Boolean(options.prune);
  const force = Boolean(options.force);
  const env = options.env ?? process.env;

  const wantRules =
    sectionEnabled(options.only, "rules") &&
    (project.rulesSource !== undefined ||
      manifest.indexes !== undefined ||
      manifest.indexedFields !== undefined ||
      manifest.fullTextFields !== undefined ||
      manifest.vectorFields !== undefined);
  const wantExtensions = sectionEnabled(options.only, "extensions") && manifest.extensions !== undefined;
  const wantApis =
    sectionEnabled(options.only, "apis") &&
    (Object.keys(project.apis).length > 0 || manifest.apis !== undefined || project.apisDir !== undefined);
  const wantBindings = sectionEnabled(options.only, "bindings") && manifest.bindings !== undefined;
  const wantPages = sectionEnabled(options.only, "pages") && project.pagesDir !== undefined;
  const wantTemplate = sectionEnabled(options.only, "template") && manifest.template !== undefined;
  const wantSeed = Boolean(options.seed) && sectionEnabled(options.only, "seed");

  // 1. Inspect live state in parallel for all enabled sections
  const [liveRules, liveExtensionsRes, liveApisRes, liveBindingsRes, liveTemplates] = await Promise.all([
    wantRules
      ? (connection.call("rules_inspect", { databaseId, action: "get" }) as Promise<ActiveRulesBundle>)
      : Promise.resolve(null),
    wantExtensions
      ? (connection.call("extensions_manage", { action: "list", databaseId }) as Promise<{
          extensions: InstalledExtensionRecord[];
        }>)
      : Promise.resolve(null),
    wantApis
      ? (connection.call("apis_manage", { databaseId, action: "list" }) as Promise<{ apis: LiveApiRecord[] }>)
      : Promise.resolve(null),
    wantBindings
      ? (connection.call("bindings_manage", { databaseId, action: "list" }) as Promise<{ bindings: InstalledBinding[] }>)
      : Promise.resolve(null),
    wantTemplate
      ? (connection.call("org_inspect", { section: "templates" }) as Promise<DatabaseTemplateInfo[]>)
      : Promise.resolve(null),
  ]);

  // 2. Plan every section BEFORE mutating anything
  let hasChanges = false;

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
    const nextRules = project.rulesSource ?? liveRules.rules;
    const nextIndexes = manifest.indexes ?? liveRules.indexes ?? [];
    const nextIndexedFields = manifest.indexedFields ?? liveRules.indexedFields ?? [];
    const nextFullText = manifest.fullTextFields ?? liveRules.fullTextFields ?? [];
    const nextVector = manifest.vectorFields ?? liveRules.vectorFields ?? [];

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

    rulesChanged = force || !(sameRules && sameIndexes && sameIndexedFields && sameFullText && sameVector);
    if (rulesChanged) {
      // Validate server-side with rules_inspect(plan) before taking a checkpoint or mutating anything
      const plan = (await connection.call("rules_inspect", {
        databaseId,
        action: "plan",
        bundle: desiredRulesBundle,
      })) as import("@flamingo/protocol").RulesPlanResult;
      assertPlanValid(plan);
      hasChanges = true;
    }
  }

  // 2b. Extensions plan
  const extensionsToInstall: string[] = [];
  const extensionsUnchanged: string[] = [];
  const extensionsToRemove: string[] = [];
  if (wantExtensions && liveExtensionsRes) {
    const desired = manifest.extensions ?? [];
    const liveDbExts = liveExtensionsRes.extensions.filter((e) => e.scope === "database");
    const liveIds = new Set(liveExtensionsRes.extensions.map((e) => e.id));
    const liveSources = new Set(
      liveExtensionsRes.extensions.map((e) => e.sourceUrl).filter((s): s is string => typeof s === "string"),
    );
    for (const src of desired) {
      const already = liveIds.has(src) || liveSources.has(src);
      if (force || !already) {
        extensionsToInstall.push(src);
      } else {
        extensionsUnchanged.push(src);
      }
    }
    if (prune) {
      const desiredSet = new Set(desired);
      for (const live of liveDbExts) {
        if (!desiredSet.has(live.id) && (!live.sourceUrl || !desiredSet.has(live.sourceUrl))) {
          extensionsToRemove.push(live.id);
        }
      }
    }
    if (extensionsToInstall.length > 0 || extensionsToRemove.length > 0) hasChanges = true;
  }

  // 2c. APIs plan
  const apisToInstall: Array<{ id: string; api: PageApi }> = [];
  const apisUnchanged: string[] = [];
  const apisToRemove: string[] = [];
  const preservedSecrets: string[] = [];
  const unsetSecrets: string[] = [];

  if (wantApis && liveApisRes) {
    const liveById = new Map<string, LiveApiRecord>(liveApisRes.apis.map((a) => [a.id, a]));
    for (const [id, spec] of Object.entries(project.apis).sort(([a], [b]) => a.localeCompare(b))) {
      const existing = liveById.get(id);
      const resolved = resolveApiForInstall(id, spec, existing, env);
      preservedSecrets.push(...resolved.preservedSecrets);
      unsetSecrets.push(...resolved.unsetSecrets);
      const unchanged =
        !force &&
        !resolved.hasSecretWrite &&
        existing !== undefined &&
        stableJson(normalizeApiForComparison(resolved.api as unknown as LiveApiRecord)) ===
          stableJson(normalizeApiForComparison(existing));
      if (unchanged) {
        apisUnchanged.push(id);
      } else {
        apisToInstall.push({ id, api: resolved.api });
      }
    }
    if (prune) {
      for (const liveId of [...liveById.keys()].sort()) {
        if (!(liveId in project.apis)) apisToRemove.push(liveId);
      }
    }
    if (apisToInstall.length > 0 || apisToRemove.length > 0) hasChanges = true;
  }

  // 2d. Bindings plan
  const bindingsToInstall: string[] = [];
  const bindingsUnchanged: string[] = [];
  const bindingsToRemove: string[] = [];
  if (wantBindings && liveBindingsRes) {
    const liveByName = new Map(liveBindingsRes.bindings.map((b) => [b.name, b]));
    for (const [name, desired] of Object.entries(project.bindings).sort(([a], [b]) => a.localeCompare(b))) {
      const live = liveByName.get(name);
      if (!force && live && sameBinding(desired, live)) {
        bindingsUnchanged.push(name);
      } else {
        bindingsToInstall.push(name);
      }
    }
    if (prune) {
      for (const name of [...liveByName.keys()].sort()) {
        if (!(name in project.bindings)) bindingsToRemove.push(name);
      }
    }
    if (bindingsToInstall.length > 0 || bindingsToRemove.length > 0) hasChanges = true;
  }

  // 2e. Pages plan (dry-run check first so we know whether to checkpoint!)
  let pagesPreview: PushPagesResult | undefined;
  const pagesOptions = project.pagesDir
    ? {
        spa: manifest.pages?.spa,
        hideChrome: manifest.pages?.hideChrome,
        theme: manifest.pages?.theme,
        cacheControl: manifest.pages?.cacheControl,
        alwaysAsset: manifest.pages?.alwaysAsset,
        ignore: manifest.pages?.ignore,
        routes: manifest.pages?.routes,
        ignoreHtmlErrors: options.ignoreHtmlErrors === true || manifest.pages?.lint === false,
        prune,
        force,
        fetch: options.fetch,
      }
    : undefined;

  if (wantPages && project.pagesDir && pagesOptions) {
    pagesPreview = await pushPagesDirectory(connection, databaseId, project.pagesDir, {
      ...pagesOptions,
      dryRun: true,
    });
    if (pagesPreview.uploaded > 0 || pagesPreview.pruned > 0) hasChanges = true;
  }

  // 2f. Template plan
  let templateChanged = false;
  let currentTemplate: DatabaseTemplateInfo | null = null;
  if (wantTemplate && liveTemplates) {
    currentTemplate = liveTemplates.find((t) => t.databaseId === databaseId) ?? null;
    const desired = manifest.template ?? null;
    if (desired === null) {
      templateChanged = force || currentTemplate !== null;
    } else {
      templateChanged =
        force ||
        currentTemplate === null ||
        currentTemplate.title !== desired.title ||
        (currentTemplate.description ?? "") !== (desired.description ?? "");
    }
    if (templateChanged) hasChanges = true;
  }

  // 2g. Seed plan (only when --seed is explicitly passed)
  let seedDocsToCreate: ProjectSeedDocument[] = [];
  let seedSkipped = 0;
  let seedTotal = 0;
  if (wantSeed) {
    if (!project.seedPath) {
      throw new FlamingoError(
        "NOT_FOUND",
        `--seed was passed but no seed file (seed.jsonc / seed.json) was found in '${project.dir}'.`,
      );
    }
    const docs = await loadSeedDocuments(project.seedPath);
    seedTotal = docs.length;
    // Check existing records per collection so --seed is idempotent for docs with explicit IDs
    const existingByPath = new Set<string>();
    const collectionsWithIds = [...new Set(docs.filter((d) => d.id).map((d) => d.collection))];
    for (const col of collectionsWithIds) {
      let cursor: string | null = null;
      do {
        const res = (await connection.call("records_query", {
          databaseId,
          collection: col,
          limit: 100,
          cursor,
        })) as { records: Array<{ path: string }>; nextCursor: string | null };
        for (const r of res.records) existingByPath.add(r.path);
        cursor = res.nextCursor;
      } while (cursor);
    }
    for (const doc of docs) {
      if (doc.id && existingByPath.has(`${doc.collection}/${doc.id}`)) {
        seedSkipped += 1;
      } else {
        seedDocsToCreate.push(doc);
      }
    }
    if (seedDocsToCreate.length > 0) hasChanges = true;
  }

  // 3. Dry-run exits before any writes or checkpoints
  if (dryRun) {
    return {
      projectDir: project.dir,
      manifestPath: project.manifestPath,
      databaseId,
      dryRun: true,
      hasChanges,
      ...(wantRules && desiredRulesBundle
        ? {
            rules: {
              changed: rulesChanged,
              applied: false,
              indexesCount: desiredRulesBundle.indexes.length,
            },
          }
        : {}),
      ...(wantExtensions && liveExtensionsRes
        ? {
            extensions: {
              changed: extensionsToInstall.length > 0 || extensionsToRemove.length > 0,
              applied: false,
              installed: extensionsToInstall,
              unchanged: extensionsUnchanged,
              removed: extensionsToRemove,
            },
          }
        : {}),
      ...(wantApis
        ? {
            apis: {
              installed: apisToInstall.map((a) => a.id),
              unchanged: apisUnchanged,
              removed: apisToRemove,
              preservedSecrets,
              unsetSecrets,
            },
          }
        : {}),
      ...(wantBindings
        ? { bindings: { installed: bindingsToInstall, unchanged: bindingsUnchanged, removed: bindingsToRemove } }
        : {}),
      ...(pagesPreview ? { pages: pagesPreview } : {}),
      ...(wantTemplate
        ? {
            template: {
              changed: templateChanged,
              applied: false,
              template: currentTemplate,
            },
          }
        : {}),
      ...(wantSeed
        ? {
            seed: {
              created: seedDocsToCreate.length,
              skipped: seedSkipped,
              total: seedTotal,
            },
          }
        : {}),
    };
  }

  // 4. Take an automatic safety checkpoint before applying mutations (unless --no-checkpoint or freshly created DB)
  let checkpointId: string | undefined;
  if (hasChanges && !options.noCheckpoint && !options.isNewDatabase) {
    const label = `sync ${manifest.name ?? basename(project.dir)}`;
    const cp = (await connection.call("database_manage", {
      action: "checkpoint",
      databaseId,
      label,
    })) as import("@flamingo/protocol").CheckpointRecord;
    checkpointId = cp.checkpointId;
  }

  // 5. Apply in safe dependency order
  let appliedRulesVersion: number | undefined;
  if (wantRules && desiredRulesBundle && rulesChanged) {
    const res = (await connection.call("rules_manage", {
      databaseId,
      action: "apply",
      bundle: desiredRulesBundle,
    })) as import("@flamingo/protocol").RulesApplyResult;
    appliedRulesVersion = res.version;
  }

  if (wantExtensions) {
    for (const source of extensionsToInstall) {
      await connection.call("extensions_manage", {
        action: "install",
        databaseId,
        scope: "database",
        source,
      });
    }
    for (const extensionId of extensionsToRemove) {
      await connection.call("extensions_manage", {
        action: "remove",
        databaseId,
        scope: "database",
        extensionId,
      });
    }
  }

  if (wantApis) {
    for (const item of apisToInstall) {
      await connection.call("apis_manage", {
        databaseId,
        action: "install",
        id: item.id,
        api: item.api,
      });
    }
    for (const id of apisToRemove) {
      await connection.call("apis_manage", { databaseId, action: "remove", id });
    }
  }

  // Bindings after APIs: a binding's fetch() reaches the outside APIs installed in flamingo:apis.
  if (wantBindings) {
    for (const name of bindingsToInstall) {
      await connection.call("bindings_manage", { databaseId, action: "install", name, binding: project.bindings[name] });
    }
    for (const name of bindingsToRemove) {
      await connection.call("bindings_manage", { databaseId, action: "remove", name });
    }
  }

  let pagesResult = pagesPreview;
  if (wantPages && project.pagesDir && pagesOptions && pagesPreview && (pagesPreview.uploaded > 0 || pagesPreview.pruned > 0)) {
    pagesResult = await pushPagesDirectory(connection, databaseId, project.pagesDir, {
      ...pagesOptions,
      dryRun: false,
    });
  } else if (pagesResult) {
    pagesResult = { ...pagesResult, dryRun: false };
    delete pagesResult.dryRun;
  }

  let appliedTemplate: DatabaseTemplateInfo | null = currentTemplate;
  if (wantTemplate && templateChanged) {
    appliedTemplate = (await connection.call("database_manage", {
      action: "update",
      databaseId,
      template: manifest.template ?? null,
    })) as DatabaseTemplateInfo | null;
  }

  if (wantSeed && seedDocsToCreate.length > 0) {
    const ops: BatchOperation[] = seedDocsToCreate.map((doc) => ({
      op: "create",
      collection: doc.collection,
      ...(doc.id ? { id: doc.id } : {}),
      data: doc.data,
    }));
    for (let i = 0; i < ops.length; i += MAX_BATCH_OPS) {
      await connection.call("records_mutate", { databaseId, operations: ops.slice(i, i + MAX_BATCH_OPS) });
    }
  }

  return {
    projectDir: project.dir,
    manifestPath: project.manifestPath,
    databaseId,
    dryRun: false,
    hasChanges,
    ...(checkpointId ? { checkpointId } : {}),
    ...(wantRules && desiredRulesBundle
      ? {
          rules: {
            changed: rulesChanged,
            applied: rulesChanged,
            ...(appliedRulesVersion !== undefined ? { version: appliedRulesVersion } : {}),
            indexesCount: desiredRulesBundle.indexes.length,
          },
        }
      : {}),
    ...(wantExtensions && liveExtensionsRes
      ? {
          extensions: {
            changed: extensionsToInstall.length > 0 || extensionsToRemove.length > 0,
            applied: extensionsToInstall.length > 0 || extensionsToRemove.length > 0,
            installed: extensionsToInstall,
            unchanged: extensionsUnchanged,
            removed: extensionsToRemove,
          },
        }
      : {}),
    ...(wantApis
      ? {
          apis: {
            installed: apisToInstall.map((a) => a.id),
            unchanged: apisUnchanged,
            removed: apisToRemove,
            preservedSecrets,
            unsetSecrets,
          },
        }
      : {}),
    ...(wantBindings
      ? { bindings: { installed: bindingsToInstall, unchanged: bindingsUnchanged, removed: bindingsToRemove } }
      : {}),
    ...(pagesResult ? { pages: pagesResult } : {}),
    ...(wantTemplate
      ? {
          template: {
            changed: templateChanged,
            applied: templateChanged,
            template: appliedTemplate,
          },
        }
      : {}),
    ...(wantSeed
      ? {
          seed: {
            created: seedDocsToCreate.length,
            skipped: seedSkipped,
            total: seedTotal,
          },
        }
      : {}),
  };
}

/* ----------------------------- Pull Live DB -> Disk ----------------------------- */

export interface PullProjectOptions {
  clean?: boolean;
  dryRun?: boolean;
  pagesDir?: string;
  fetch?: typeof globalThis.fetch;
}

export interface PullProjectResult {
  projectDir: string;
  manifestPath: string;
  rulesPath: string;
  pagesDir?: string;
  pagesPulled: number;
  pagesRemoved: number;
  apisDir?: string;
  apisPulled: string[];
  bindingsDir?: string;
  bindingsPulled: string[];
  dryRun?: boolean;
}

function inferPagesManifestConfig(pages: readonly PageSummary[], pagesDirRel: string): ProjectPagesConfig {
  const htmlPages = pages.filter((p) => p.contentType.toLowerCase().includes("text/html"));
  const indexPage = pages.find((p) => p.route === "/index.html");
  const spa = indexPage?.spaFallback === true;

  // Majority / uniform defaults across HTML pages
  const hideChrome = htmlPages.length > 0 && htmlPages.every((p) => p.hideChrome);
  const themes = new Set<PageThemeMode>(htmlPages.map((p) => p.theme));
  const defaultTheme: PageThemeMode = themes.size === 1 ? [...themes][0]! : "inherit";
  const caches = new Set(pages.map((p) => p.cacheControl ?? "private, no-store"));
  const defaultCache = caches.size === 1 ? [...caches][0]! : "private, no-store";

  const routes: Record<string, ProjectPageRouteOverride> = {};
  for (const p of pages) {
    const html = p.contentType.toLowerCase().includes("text/html");
    const override: ProjectPageRouteOverride = {};
    const expectedSpa = spa && p.route === "/index.html";
    if (p.spaFallback !== expectedSpa) override.spaFallback = p.spaFallback;
    if (html && p.hideChrome !== hideChrome) override.hideChrome = p.hideChrome;
    if (html && p.theme !== defaultTheme) override.theme = p.theme;
    const pCache = p.cacheControl ?? "private, no-store";
    if (pCache !== defaultCache) override.cacheControl = pCache;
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

function formatManifestJsonc(manifest: Record<string, unknown>): string {
  const header = [
    "// Flamingo database project manifest (JSONC — comments and trailing commas are supported).",
    "// Sync to a live database with: npx @semistrict/flamingo sync",
    "// Preview changes without writing: npx @semistrict/flamingo diff",
  ].join("\n");
  return `${header}\n${JSON.stringify(manifest, null, 2)}\n`;
}

function formatApiJsonc(id: string, data: Record<string, unknown>): string {
  const header = [
    `// Installed outside API: flamingo:apis/${id}`,
    "// Secret fields set to null preserve the encrypted secret already stored on the database.",
    '// To populate a secret from your environment during `npx @semistrict/flamingo sync`, use: { "$secretEnv": "MY_SECRET_VAR" }',
  ].join("\n");
  return `${header}\n${JSON.stringify(data, null, 2)}\n`;
}

/** Pull a live database's developer-configured state into a Flamingo project directory. */
export async function pullProject(
  connection: FlamingoConnection,
  databaseId: string,
  dir: string,
  options: PullProjectOptions = {},
): Promise<PullProjectResult> {
  const root = resolve(dir);
  const pagesDirRel = options.pagesDir ?? DEFAULT_PAGES_DIR;

  const [overview, rulesBundle, extensionsRes, apisRes, bindingsRes, pagesList, templatesList] = await Promise.all([
    connection.call("org_inspect", { section: "overview" }) as Promise<{ databases: Array<{ id: string; name: string }> }>,
    connection.call("rules_inspect", { databaseId, action: "get" }) as Promise<ActiveRulesBundle>,
    connection.call("extensions_manage", { action: "list", databaseId }) as Promise<{ extensions: InstalledExtensionRecord[] }>,
    connection.call("apis_manage", { databaseId, action: "list" }) as Promise<{ apis: LiveApiRecord[] }>,
    connection.call("bindings_manage", { databaseId, action: "list" }) as Promise<{ bindings: InstalledBinding[] }>,
    listPages(connection, databaseId),
    connection.call("org_inspect", { section: "templates" }) as Promise<DatabaseTemplateInfo[]>,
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
    .filter((e) => e.scope === "database")
    .map((e) => e.sourceUrl ?? e.id);
  if (dbExts.length > 0) manifestObj.extensions = dbExts;
  if (pagesList.length > 0) manifestObj.pages = inferPagesManifestConfig(pagesList, pagesDirRel);
  if (apisRes.apis.length > 0) manifestObj.apis = DEFAULT_APIS_DIR;
  const bindingFiles = bindingsRes.bindings.map((b) => ({ binding: b, source: bindingSourceFile(b.name) }));
  if (bindingFiles.length > 0) {
    manifestObj.bindings = Object.fromEntries(
      bindingFiles.map(({ binding, source }) => [binding.name, { description: binding.description, source } satisfies ProjectBindingSpec]),
    );
  }
  if (templateMeta) {
    manifestObj.template = {
      title: templateMeta.title,
      ...(templateMeta.description ? { description: templateMeta.description } : {}),
    } satisfies DatabaseTemplateInput;
  }

  const manifestPath = join(root, PROJECT_MANIFEST_FILENAME);
  const rulesPath = join(root, DEFAULT_RULES_FILENAME);
  const pagesAbs = pagesList.length > 0 ? join(root, pagesDirRel) : undefined;
  const apisAbs = apisRes.apis.length > 0 ? join(root, DEFAULT_APIS_DIR) : undefined;
  const apisPulled = apisRes.apis.map((a) => a.id).sort();
  const bindingsAbs = bindingFiles.length > 0 ? join(root, DEFAULT_BINDINGS_DIR) : undefined;

  let pagesPulled = 0;
  let pagesRemoved = 0;

  if (!options.dryRun) {
    await mkdir(root, { recursive: true });
    await writeFile(manifestPath, formatManifestJsonc(manifestObj), "utf8");
    const formattedRules = `${canonicalizeRules(rulesBundle.rules)}\n`;
    await writeFile(rulesPath, formattedRules, "utf8");

    if (apisAbs) {
      await mkdir(apisAbs, { recursive: true });
      for (const api of apisRes.apis) {
        const redacted = redactApiSecretsForDisk(api);
        await writeFile(join(apisAbs, `${api.id}.jsonc`), formatApiJsonc(api.id, redacted), "utf8");
      }
    }

    if (bindingsAbs) {
      await mkdir(bindingsAbs, { recursive: true });
      for (const { binding, source } of bindingFiles) await writeFile(join(root, source), binding.source, "utf8");
    }
  }

  if (pagesAbs) {
    const pullRes = await pullPagesDirectory(connection, databaseId, pagesAbs, {
      clean: options.clean,
      dryRun: options.dryRun,
      fetch: options.fetch,
    });
    pagesPulled = pullRes.pulled;
    pagesRemoved = pullRes.removed;
  }

  return {
    projectDir: root,
    manifestPath,
    rulesPath,
    ...(pagesAbs ? { pagesDir: pagesAbs } : {}),
    pagesPulled,
    pagesRemoved,
    ...(apisAbs ? { apisDir: apisAbs } : {}),
    apisPulled,
    ...(bindingsAbs ? { bindingsDir: bindingsAbs } : {}),
    bindingsPulled: bindingFiles.map((f) => f.binding.name),
    ...(options.dryRun ? { dryRun: true } : {}),
  };
}

/* ----------------------------- Scaffold New Project ----------------------------- */

export interface InitProjectOptions {
  name?: string;
  force?: boolean;
  withPages?: boolean;
  comments?: boolean;
}

export interface InitProjectResult {
  projectDir: string;
  files: string[];
}

const STARTER_RULES = `// Flamingo Security Rules
// Every org member reads every document (including hosted pages); owners write.
match /{document=**} {
  allow read: if request.auth != null && request.auth.token.flamingo.org_member == true;
}

// Example: allow signed-in org members to create/update items.
match /items/{itemId} {
  allow create, update: if request.auth != null && request.auth.token.flamingo.org_member == true;
}
`;

const STARTER_INDEX_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Flamingo App</title>
  <link rel="stylesheet" href="/__flamingo/ui.css" />
  <script type="module" src="/__flamingo/ui.js"></script>
</head>
<body>
  <main class="fl-page fl-stack" style="--fl-page-max: 44rem;">
    <header class="fl-row fl-row-between">
      <div>
        <h1 style="margin: 0; font-size: 1.5rem;">Flamingo App</h1>
        <p id="status" style="margin: 4px 0 0; color: var(--muted-foreground); font-size: 13px;">Connecting…</p>
      </div>
      <span id="count" class="fl-badge">0 items</span>
    </header>

    <section class="fl-card">
      <div class="fl-card-body fl-stack fl-stack-sm">
        <form id="create-form" class="fl-row fl-row-sm fl-row-nowrap">
          <input id="title-input" class="fl-input" placeholder="Add a new item…" required />
          <button type="submit" class="fl-btn fl-btn-primary">Add</button>
        </form>
        <div id="items" class="fl-stack fl-stack-xs"></div>
      </div>
    </section>
  </main>
  <script type="module" src="./app.js"></script>
</body>
</html>
`;

const STARTER_APP_JS = `import { createSiteClient } from "/__flamingo/client.js";
import { flToast } from "/__flamingo/ui.js";

const { db, site } = await createSiteClient();
const statusEl = document.getElementById("status");
const countEl = document.getElementById("count");
const itemsEl = document.getElementById("items");
const formEl = document.getElementById("create-form");
const titleInput = document.getElementById("title-input");

statusEl.textContent = \`Signed in as \${site.viewer.name ?? site.viewer.principalType}\`;

const byId = new Map();
function render() {
  const records = [...byId.values()];
  countEl.textContent = \`\${records.length} \${records.length === 1 ? "item" : "items"}\`;
  if (records.length === 0) {
    const empty = document.createElement("div");
    empty.className = "fl-empty";
    empty.textContent = "No items yet. Add your first item above.";
    itemsEl.replaceChildren(empty);
    return;
  }
  itemsEl.replaceChildren(
    ...records.map((rec) => {
      const row = document.createElement("div");
      row.className = "fl-row fl-row-between";
      row.style.padding = "8px 10px";
      row.style.borderRadius = "calc(var(--radius) - 2px)";
      row.style.border = "1px solid var(--border)";
      const title = document.createElement("span");
      title.textContent = rec.data.title ?? rec.id;
      row.appendChild(title);
      return row;
    }),
  );
}

formEl.addEventListener("submit", async (e) => {
  e.preventDefault();
  const title = titleInput.value.trim();
  if (!title) return;
  try {
    await db.collection("items").create({ title });
    titleInput.value = "";
    flToast({ title: "Item added", variant: "success" });
  } catch (err) {
    flToast({ title: err?.message ?? "Could not add item", variant: "error" });
  }
});

db.collection("items").subscribe(
  { includeInitial: true },
  {
    onSnapshot: (records) => {
      byId.clear();
      for (const r of records) byId.set(r.id, r);
      render();
    },
    onCreate: (r) => {
      byId.set(r.id, r);
      render();
    },
    onUpdate: (r) => {
      byId.set(r.id, r);
      render();
    },
    onDelete: (r) => {
      byId.delete(r.id);
      render();
    },
  },
);
`;

/** Scaffold a new Flamingo database project directory on disk. */
export async function initProject(dir: string, options: InitProjectOptions = {}): Promise<InitProjectResult> {
  const root = resolve(dir);
  const manifestPath = join(root, PROJECT_MANIFEST_FILENAME);
  if (!options.force && (await findManifestPath(root))) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `A Flamingo manifest already exists in '${root}'. Pass --force to overwrite.`,
    );
  }

  const name = options.name ?? (basename(root) || "my-flamingo-app");
  const withPages = options.withPages !== false;

  const manifestLines = [
    "// Flamingo database project manifest (JSONC — comments and trailing commas are supported).",
    "// Sync to a live database: npx @semistrict/flamingo sync  (or `npx @semistrict/flamingo sync --create` for a brand-new DB)",
    "{",
    '  "schemaVersion": 1,',
    `  "name": ${JSON.stringify(name)},`,
    '  "rules": "flamingo.rules",',
    "  // Equality-indexed fields (nothing is indexed unless declared; queries read at most 5000 documents):",
    '  // "indexedFields": [{ "match": "tasks/{taskId}", "fields": ["status"] }],',
    "  // Composite, full-text, or vector index specs:",
    '  // "indexes": [],',
    ...(options.comments
      ? ['  "extensions": ["comments"],']
      : ['  // "extensions": ["comments"],']),
    ...(withPages
      ? [
          '  "pages": {',
          '    "dir": "pages",',
          '    "spa": true,',
          '    "theme": "inherit", // "inherit" | "flamingo" | "none"',
          "  },",
        ]
      : []),
    '  // Outside APIs: drop <id>.jsonc files in apis/ or declare inline under "apis": { ... }',
    '  // "apis": "apis",',
    "  // Stored bindings: live objects pages and agents' code use as env.<NAME>",
    '  // "bindings": { "TASKS": { "description": "...", "source": "bindings/tasks.ts" } },',
    "}",
    "",
  ];

  const written: string[] = [];
  await mkdir(root, { recursive: true });
  await writeFile(manifestPath, manifestLines.join("\n"), "utf8");
  written.push(PROJECT_MANIFEST_FILENAME);

  const rulesPath = join(root, DEFAULT_RULES_FILENAME);
  if (options.force || !(await fileExists(rulesPath))) {
    await writeFile(rulesPath, STARTER_RULES, "utf8");
    written.push(DEFAULT_RULES_FILENAME);
  }

  if (withPages) {
    const pagesDir = join(root, DEFAULT_PAGES_DIR);
    await mkdir(pagesDir, { recursive: true });
    const htmlPath = join(pagesDir, "index.html");
    const jsPath = join(pagesDir, "app.js");
    if (options.force || !(await fileExists(htmlPath))) {
      await writeFile(htmlPath, STARTER_INDEX_HTML, "utf8");
      written.push(`${DEFAULT_PAGES_DIR}/index.html`);
    }
    if (options.force || !(await fileExists(jsPath))) {
      await writeFile(jsPath, STARTER_APP_JS, "utf8");
      written.push(`${DEFAULT_PAGES_DIR}/app.js`);
    }
  }

  return { projectDir: root, files: written };
}

/* ----------------------------- Watch Mode ----------------------------- */

const WATCH_IGNORES = new Set(["node_modules", ".git", "Thumbs.db", ".DS_Store"]);

/** Watch a project directory and run `onSync` whenever manifest, rules, pages, or APIs change. */
export async function watchProjectDirectory(
  dir: string,
  onSync: (initial: boolean) => Promise<void>,
  options: { debounceMs?: number; signal?: AbortSignal } = {},
): Promise<void> {
  const debounceMs = options.debounceMs ?? 250;
  await onSync(true);

  return new Promise<void>((resolvePromise, rejectPromise) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let running = false;
    let rerun = false;

    const trigger = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(async () => {
        if (running) {
          rerun = true;
          return;
        }
        running = true;
        try {
          await onSync(false);
        } catch (err) {
          watcher.close();
          rejectPromise(err);
          return;
        } finally {
          running = false;
          if (rerun) {
            rerun = false;
            trigger();
          }
        }
      }, debounceMs);
    };

    const watcher = fsWatch(dir, { recursive: true }, (_eventType, filename) => {
      if (filename) {
        const parts = filename.split(sep);
        if (parts.some((p) => WATCH_IGNORES.has(p))) return;
        // Ignore hidden files (e.g. .flamingo.json, editor swap files)
        if (parts.some((p) => p.startsWith("."))) return;
      }
      trigger();
    });

    const stop = () => {
      if (timer) clearTimeout(timer);
      watcher.close();
      resolvePromise();
    };

    if (options.signal) {
      if (options.signal.aborted) stop();
      else options.signal.addEventListener("abort", stop, { once: true });
    }
  });
}
