import { inferMime, isHtmlPage, sha256Hex } from "@flamingo/core";
import {
  createId,
  DatabaseProjectManifestSchema,
  DEFAULT_APIS_DIR,
  DEFAULT_PAGES_DIR,
  DEFAULT_RULES_FILENAME,
  doNames,
  FlamingoError,
  MAX_BATCH_OPS,
  PageApiSchema,
  parseBindingDefinition,
  parseJsonc,
  ProjectApiSpecSchema,
  ProjectSeedFileSchema,
  RESERVED_APIS_COLLECTION,
  RESERVED_BINDINGS_COLLECTION,
  RESERVED_PAGES_COLLECTION,
  type AuditSource,
  type AuthContext,
  type BatchOperation,
  type CompositeIndexSpec,
  type DatabaseMeta,
  type DatabaseProjectManifest,
  type DatabaseTemplateInfo,
  type FullTextFieldsSpec,
  type IndexedFieldsSpec,
  type PageApi,
  type PageThemeMode,
  type ProjectApiSpec,
  type ProjectSeedDocument,
  type StarterCategory,
  type VectorFieldsSpec,
} from "@flamingo/protocol";
import { auditActorFromAuth } from "./auth.ts";
import { assertCanOwnCopy, resolveCopyFolder } from "./copies.ts";
import type { Env } from "./env.ts";
import { installExtensionFromSource } from "./extensions.ts";

/**
 * Built-in Day-1 interactive starters bundled at build time from `examples/<name>/`.
 *
 * Uses Vite's build-time `import.meta.glob(..., { query: "?raw", eager: true })` so every starter
 * (manifest, Security Rules, seed records, stored bindings, outside APIs, and `flamingo:pages`
 * assets) is statically inlined into the Worker bundle — zero runtime filesystem access, zero DO
 * lookups, and zero superadmin/deployment setup on both hosted and self-hosted Flamingo.
 */

export const BUILTIN_STARTER_ORG_ID = "flamingo";
const BUILTIN_STARTER_UPDATED_AT = "2026-01-01T00:00:00.000Z";

export interface BuiltinStarterPage {
  route: string;
  contentType: string;
  body: string;
  spaFallback?: boolean;
  hideChrome?: boolean;
  theme?: PageThemeMode;
  cacheControl?: string;
}

export interface BuiltinStarterBinding {
  name: string;
  description: string;
  source: string;
}

export interface BuiltinStarterApi {
  id: string;
  api: PageApi;
}

export interface BuiltinStarter {
  slug: string;
  dirName: string;
  title: string;
  summary: string;
  description: string;
  category: StarterCategory;
  order: number;
  highlights: string[];
  requiresConnections: string[];
  rules: string;
  indexes: CompositeIndexSpec[];
  indexedFields: IndexedFieldsSpec[];
  fullTextFields: FullTextFieldsSpec[];
  vectorFields: VectorFieldsSpec[];
  extensions: string[];
  pages: BuiltinStarterPage[];
  apis: BuiltinStarterApi[];
  bindings: BuiltinStarterBinding[];
  seed: ProjectSeedDocument[];
}

const EXAMPLE_PREFIX = "../../../examples/";

const RAW_MANIFESTS = import.meta.glob<string>("../../../examples/*/flamingo.jsonc", {
  query: "?raw",
  import: "default",
  eager: true,
});

const RAW_FILES = import.meta.glob<string>(
  [
    "../../../examples/*/flamingo.rules",
    "../../../examples/*/seed.jsonc",
    "../../../examples/*/seed.json",
    "../../../examples/*/pages/**/*.{html,css,js,mjs,svg,json,txt}",
    "../../../examples/*/bindings/**/*.{ts,js}",
    "../../../examples/*/apis/*.{jsonc,json}",
  ],
  {
    query: "?raw",
    import: "default",
    eager: true,
  },
);

function normalizeRelPath(rel: string): string {
  return rel.replace(/^\.\/+/, "").replaceAll("\\", "/");
}

function resolveStarterApi(spec: ProjectApiSpec): PageApi {
  return PageApiSchema.parse({
    ...(spec.name !== undefined ? { name: spec.name } : {}),
    ...(spec.description !== undefined ? { description: spec.description } : {}),
    hosts: spec.hosts,
    paths: spec.paths,
    methods: spec.methods,
    auth: spec.auth,
  });
}

function loadBundledStarters(): BuiltinStarter[] {
  const filesByDir = new Map<string, Map<string, string>>();
  for (const [globPath, content] of Object.entries(RAW_FILES)) {
    if (!globPath.startsWith(EXAMPLE_PREFIX)) continue;
    const rest = globPath.slice(EXAMPLE_PREFIX.length);
    const slash = rest.indexOf("/");
    if (slash < 1) continue;
    const dirName = rest.slice(0, slash);
    const relPath = rest.slice(slash + 1);
    let map = filesByDir.get(dirName);
    if (!map) {
      map = new Map<string, string>();
      filesByDir.set(dirName, map);
    }
    map.set(relPath, content);
  }

  const starters: BuiltinStarter[] = [];
  for (const [globPath, rawManifest] of Object.entries(RAW_MANIFESTS)) {
    if (!globPath.startsWith(EXAMPLE_PREFIX)) continue;
    const rest = globPath.slice(EXAMPLE_PREFIX.length);
    const dirName = rest.slice(0, rest.indexOf("/"));
    if (!dirName) continue;

    const manifest: DatabaseProjectManifest = DatabaseProjectManifestSchema.parse(
      parseJsonc(rawManifest, `examples/${dirName}/flamingo.jsonc`),
    );
    if (!manifest.starter) continue;

    const meta = manifest.starter;
    const dirFiles = filesByDir.get(dirName) ?? new Map<string, string>();

    const rulesRel = normalizeRelPath(manifest.rules ?? DEFAULT_RULES_FILENAME);
    const rules = dirFiles.get(rulesRel);
    if (rules === undefined) {
      throw new Error(`Built-in starter '${meta.slug}' is missing rules file '${rulesRel}'.`);
    }

    let seed: ProjectSeedDocument[] = [];
    if (manifest.seed) {
      const seedRel = normalizeRelPath(manifest.seed);
      const rawSeed = dirFiles.get(seedRel);
      if (rawSeed === undefined) {
        throw new Error(`Built-in starter '${meta.slug}' is missing seed file '${seedRel}'.`);
      }
      const parsedSeed = ProjectSeedFileSchema.parse(parseJsonc(rawSeed, `examples/${dirName}/${seedRel}`));
      seed = Array.isArray(parsedSeed) ? parsedSeed : parsedSeed.documents;
    }

    const bindings: BuiltinStarterBinding[] = [];
    if (manifest.bindings) {
      for (const [name, spec] of Object.entries(manifest.bindings)) {
        const srcRel = normalizeRelPath(spec.source);
        const source = dirFiles.get(srcRel);
        if (source === undefined) {
          throw new Error(`Built-in starter '${meta.slug}' binding '${name}' is missing '${srcRel}'.`);
        }
        bindings.push({ name, description: spec.description, source });
      }
      bindings.sort((a, b) => a.name.localeCompare(b.name));
    }

    const apis: BuiltinStarterApi[] = [];
    if (manifest.apis && typeof manifest.apis === "object") {
      for (const [id, spec] of Object.entries(manifest.apis)) {
        apis.push({ id, api: resolveStarterApi(spec) });
      }
    } else {
      const apisPrefix = `${normalizeRelPath(typeof manifest.apis === "string" ? manifest.apis : DEFAULT_APIS_DIR)}/`;
      for (const [relPath, content] of dirFiles.entries()) {
        if (!relPath.startsWith(apisPrefix)) continue;
        const fileName = relPath.slice(apisPrefix.length);
        if (fileName.includes("/") || (!fileName.endsWith(".jsonc") && !fileName.endsWith(".json"))) continue;
        const id = fileName.replace(/\.jsonc?$/, "");
        const spec = ProjectApiSpecSchema.parse(parseJsonc(content, `examples/${dirName}/${relPath}`));
        apis.push({ id, api: resolveStarterApi(spec) });
      }
    }
    apis.sort((a, b) => a.id.localeCompare(b.id));

    const pagesCfg = manifest.pages;
    const pagesPrefix = `${normalizeRelPath(pagesCfg?.dir ?? DEFAULT_PAGES_DIR)}/`;
    const pages: BuiltinStarterPage[] = [];
    for (const [relPath, body] of [...dirFiles.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      if (!relPath.startsWith(pagesPrefix)) continue;
      const subPath = relPath.slice(pagesPrefix.length);
      const route = `/${subPath}`;
      const override = pagesCfg?.routes?.[route] ?? (route === "/index.html" ? pagesCfg?.routes?.["/"] : undefined);
      const contentType = override?.contentType ?? inferMime(subPath).type;
      const html = isHtmlPage({ contentType, route });
      const spaFallback = override?.spaFallback ?? Boolean(pagesCfg?.spa && route === "/index.html");
      const hideChrome = override?.hideChrome ?? pagesCfg?.hideChrome;
      const theme = html ? (override?.theme ?? pagesCfg?.theme) : undefined;
      const cacheControl = override?.cacheControl ?? pagesCfg?.cacheControl;
      pages.push({
        route,
        contentType,
        body,
        ...(spaFallback ? { spaFallback: true } : {}),
        ...(hideChrome !== undefined ? { hideChrome } : {}),
        ...(theme !== undefined ? { theme } : {}),
        ...(cacheControl !== undefined ? { cacheControl } : {}),
      });
    }

    starters.push({
      slug: meta.slug,
      dirName,
      title: meta.title,
      summary: meta.summary,
      description: manifest.description ?? meta.summary,
      category: meta.category,
      order: meta.order ?? 100,
      highlights: meta.highlights ?? [],
      requiresConnections: meta.requiresConnections ?? [],
      rules,
      indexes: manifest.indexes ?? [],
      indexedFields: manifest.indexedFields ?? [],
      fullTextFields: manifest.fullTextFields ?? [],
      vectorFields: manifest.vectorFields ?? [],
      extensions: manifest.extensions ?? [],
      pages,
      apis,
      bindings,
      seed,
    });
  }

  starters.sort((a, b) => a.order - b.order || a.title.localeCompare(b.title));
  return starters;
}

export const BUILTIN_STARTERS: readonly BuiltinStarter[] = loadBundledStarters();

const STARTERS_BY_SLUG = new Map<string, BuiltinStarter>(BUILTIN_STARTERS.map((s) => [s.slug, s]));

export function starterToTemplateInfo(starter: BuiltinStarter): DatabaseTemplateInfo {
  return {
    orgId: BUILTIN_STARTER_ORG_ID,
    databaseId: starter.slug,
    title: starter.title,
    description: starter.summary,
    visibility: "public",
    updatedAt: BUILTIN_STARTER_UPDATED_AT,
  };
}

export const BUILTIN_STARTER_TEMPLATES: readonly DatabaseTemplateInfo[] = BUILTIN_STARTERS.map(starterToTemplateInfo);

/**
 * Resolve a built-in starter by short slug (`"issue-tracker"`) or qualified ref (`"flamingo/issue-tracker"`).
 */
export function findBuiltinStarter(ref: string): BuiltinStarter | null {
  const trimmed = ref.trim();
  if (!trimmed) return null;
  if (!trimmed.includes("/")) {
    return STARTERS_BY_SLUG.get(trimmed) ?? null;
  }
  const [orgId, slug, ...rest] = trimmed.split("/");
  if (rest.length > 0 || orgId !== BUILTIN_STARTER_ORG_ID || !slug) return null;
  return STARTERS_BY_SLUG.get(slug) ?? null;
}

export function isBuiltinStarterRef(ref: string): boolean {
  return findBuiltinStarter(ref) !== null;
}

/**
 * Materialize a built-in starter directly into a new database owned by `caller`:
 * applies Security Rules & indexes, seeds initial documents, installs outside APIs and stored
 * bindings, and writes all `flamingo:pages` files so the live site is immediately ready.
 *
 * Retrying with an existing `id` returns that database untouched. If materialization fails
 * mid-way, the newly created database is removed so no partial database is left behind.
 */
export async function materializeBuiltinStarter(
  env: Env,
  caller: AuthContext,
  starter: BuiltinStarter,
  input: { name?: string; id?: string; folderId?: string | null },
  source: AuditSource = "api",
): Promise<DatabaseMeta> {
  const ownerId = assertCanOwnCopy(caller, "create a database from a starter");
  const folderId = await resolveCopyFolder(env, caller, input.folderId);
  const org = env.ORG_DO.getByName(doNames.org(caller.orgId));
  const actor = auditActorFromAuth(caller, source);

  const { database, created } = await org.provisionDatabase({
    name: input.name?.trim() || starter.title,
    id: input.id ?? createId("database"),
    ownerId,
    folderId,
    actorAgent: caller.actorAgent ?? null,
    actor,
    copiedFrom: { kind: "template", template: `${BUILTIN_STARTER_ORG_ID}/${starter.slug}` },
  });
  if (!created) return database;

  const ownerAuth: AuthContext = {
    ...caller,
    dbRoles: [...new Set([...caller.dbRoles, "owner"])],
    enforceRules: false,
  };
  const db = env.DATABASE_DO.getByName(doNames.database(caller.orgId, database.id));

  try {
    // 1. Apply Security Rules & index specs first so seeded documents are indexed on insert.
    await db.rulesApply(ownerAuth, {
      rules: starter.rules,
      indexes: starter.indexes,
      indexedFields: starter.indexedFields,
      fullTextFields: starter.fullTextFields,
      vectorFields: starter.vectorFields,
    });

    // 2. Seed initial documents in MAX_BATCH_OPS chunks.
    if (starter.seed.length > 0) {
      const operations: BatchOperation[] = starter.seed.map((doc) => ({
        op: "create",
        collection: doc.collection,
        ...(doc.id ? { id: doc.id } : {}),
        data: doc.data,
      }));
      for (let i = 0; i < operations.length; i += MAX_BATCH_OPS) {
        await db.batch(ownerAuth, operations.slice(i, i + MAX_BATCH_OPS));
      }
    }

    // 3. Install outside API declarations (`flamingo:apis`).
    for (const { id, api } of starter.apis) {
      await db.createRecord(ownerAuth, RESERVED_APIS_COLLECTION, api as unknown as Record<string, unknown>, { id });
    }

    // 4. Install stored bindings (`flamingo:bindings`).
    for (const binding of starter.bindings) {
      const data: Record<string, unknown> = parseBindingDefinition(binding.name, {
        description: binding.description,
        source: binding.source,
      });
      await db.createRecord(ownerAuth, RESERVED_BINDINGS_COLLECTION, data, { id: binding.name });
    }

    // 5. Write hosted site files (`flamingo:pages`); updates `hasSite` & `siteRoute` in OrgDO.
    for (const page of starter.pages) {
      const pageId = `pg_${(await sha256Hex(page.route)).slice(0, 20)}`;
      const data: Record<string, unknown> = {
        route: page.route,
        contentType: page.contentType,
        body: page.body,
        ...(page.spaFallback ? { spaFallback: true } : {}),
        ...(page.hideChrome !== undefined ? { hideChrome: page.hideChrome } : {}),
        ...(page.theme !== undefined ? { theme: page.theme } : {}),
        ...(page.cacheControl !== undefined ? { cacheControl: page.cacheControl } : {}),
      };
      await db.createRecord(ownerAuth, RESERVED_PAGES_COLLECTION, data, { id: pageId });
    }

    // 6. Install optional manifest extensions.
    for (const extSource of starter.extensions) {
      await installExtensionFromSource(env, ownerAuth, {
        scope: "database",
        databaseId: database.id,
        source: extSource,
      });
    }
  } catch (err) {
    await org
      .deleteDatabase({
        databaseId: database.id,
        confirmDatabaseId: database.id,
        actor,
      })
      .catch(() => {});
    if (err instanceof FlamingoError) throw err;
    throw err;
  }

  return (await org.getDatabaseMeta(database.id)) ?? database;
}
