import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { compileRules, inferMime, isHtmlPage, lintPageHtml } from "@flamingo/core";
import {
  DatabaseProjectManifestSchema,
  DEFAULT_APIS_DIR,
  DEFAULT_PAGES_DIR,
  DEFAULT_RULES_FILENAME,
  PageApiSchema,
  parseCollectionPath,
  parseDocumentPath,
  parseJsonc,
  PROJECT_MANIFEST_FILENAME,
  ProjectApiSpecSchema,
  ProjectSeedFileSchema,
  type CompositeIndexSpec,
  type DatabaseProjectManifest,
  type FullTextFieldsSpec,
  type IndexedFieldsSpec,
  type PageApi,
  type PageThemeMode,
  type ProjectApiSpec,
  type ProjectSeedDocument,
  type StarterCategory,
  type VectorFieldsSpec,
} from "@flamingo/protocol";

export const VIRTUAL_STARTERS_ID = "virtual:flamingo-starters";
const RESOLVED_VIRTUAL_STARTERS_ID = `\0${VIRTUAL_STARTERS_ID}`;

export const VIRTUAL_STARTERS_META_ID = "virtual:flamingo-starters-meta";
const RESOLVED_VIRTUAL_STARTERS_META_ID = `\0${VIRTUAL_STARTERS_META_ID}`;

export interface BundledStarterSummary {
  slug: string;
  title: string;
  summary: string;
  category: StarterCategory;
  order: number;
  highlights: string[];
  requiresConnections: string[];
  hasBindings: boolean;
  hasSite: boolean;
}

export interface BundledStarterPage {
  route: string;
  contentType: string;
  body: string;
  spaFallback?: boolean;
  hideChrome?: boolean;
  theme?: PageThemeMode;
  cacheControl?: string;
}

export interface BundledStarterBinding {
  name: string;
  description: string;
  source: string;
}

export interface BundledStarterApi {
  id: string;
  api: PageApi;
}

export interface BundledStarter {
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
  pages: BundledStarterPage[];
  apis: BundledStarterApi[];
  bindings: BundledStarterBinding[];
  seed: ProjectSeedDocument[];
}

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_EXAMPLES_DIR = resolve(THIS_DIR, "../../examples");

function existsFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function existsDir(dirPath: string): boolean {
  try {
    return statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out.sort();
}

function resolveStarterApi(spec: ProjectApiSpec): PageApi {
  return PageApiSchema.parse({
    ...(spec.name !== undefined ? { name: spec.name } : {}),
    ...(spec.description !== undefined ? { description: spec.description } : {}),
    hosts: spec.hosts,
    paths: spec.paths,
    methods: spec.methods,
    auth: spec.auth,
    ...(spec.gatekeeperBinding !== undefined ? { gatekeeperBinding: spec.gatekeeperBinding } : {}),
    ...(spec.resourceTypes !== undefined ? { resourceTypes: spec.resourceTypes } : {}),
  });
}

function loadStarterApis(projectDir: string, manifest: DatabaseProjectManifest, watchFiles: string[]): BundledStarterApi[] {
  const out: BundledStarterApi[] = [];
  if (manifest.apis && typeof manifest.apis === "object") {
    for (const [id, spec] of Object.entries(manifest.apis)) {
      out.push({ id, api: resolveStarterApi(spec) });
    }
    return out.sort((a, b) => a.id.localeCompare(b.id));
  }
  const apisRel = typeof manifest.apis === "string" ? manifest.apis : DEFAULT_APIS_DIR;
  const apisDir = join(projectDir, apisRel);
  if (!existsDir(apisDir)) return out;
  for (const entry of readdirSync(apisDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    if (!entry.name.endsWith(".jsonc") && !entry.name.endsWith(".json")) continue;
    const filePath = join(apisDir, entry.name);
    watchFiles.push(filePath);
    const id = entry.name.replace(/\.jsonc?$/, "");
    const spec = ProjectApiSpecSchema.parse(parseJsonc(readFileSync(filePath, "utf8"), filePath));
    out.push({ id, api: resolveStarterApi(spec) });
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Scan every `examples/<name>/flamingo.jsonc`, validate every example declaring a `starter` block, and
 * return the normalized starter bundles (plus every disk path read so Vite can watch them).
 */
export function collectStartersFromDisk(examplesDir = DEFAULT_EXAMPLES_DIR): {
  starters: BundledStarter[];
  watchFiles: string[];
} {
  const starters: BundledStarter[] = [];
  const watchFiles: string[] = [];
  const seenSlugs = new Set<string>();

  if (!existsDir(examplesDir)) {
    return { starters, watchFiles };
  }

  for (const entry of readdirSync(examplesDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const projectDir = join(examplesDir, entry.name);
    const manifestPath = join(projectDir, PROJECT_MANIFEST_FILENAME);
    if (!existsFile(manifestPath)) continue;
    watchFiles.push(manifestPath);

    const rawManifest = parseJsonc(readFileSync(manifestPath, "utf8"), manifestPath);
    const manifest = DatabaseProjectManifestSchema.parse(rawManifest);
    if (!manifest.starter) continue;

    const meta = manifest.starter;
    if (seenSlugs.has(meta.slug)) {
      throw new Error(`Duplicate starter slug '${meta.slug}' in ${manifestPath}.`);
    }
    seenSlugs.add(meta.slug);

    // Rules
    const rulesRel = manifest.rules ?? DEFAULT_RULES_FILENAME;
    const rulesPath = join(projectDir, rulesRel);
    if (!existsFile(rulesPath)) {
      throw new Error(`Starter '${meta.slug}' is missing rules file '${rulesRel}'.`);
    }
    watchFiles.push(rulesPath);
    const rules = readFileSync(rulesPath, "utf8");
    const compiled = compileRules(rules);
    if (compiled.diagnostics.length > 0) {
      throw new Error(
        `Starter '${meta.slug}' rules failed to compile: ${compiled.diagnostics.map((d) => d.message).join("; ")}`,
      );
    }

    // Seed records
    let seed: ProjectSeedDocument[] = [];
    const seedRel = manifest.seed;
    if (seedRel) {
      const seedPath = join(projectDir, seedRel);
      if (!existsFile(seedPath)) {
        throw new Error(`Starter '${meta.slug}' is missing seed file '${seedRel}'.`);
      }
      watchFiles.push(seedPath);
      const parsedSeed = ProjectSeedFileSchema.parse(parseJsonc(readFileSync(seedPath, "utf8"), seedPath));
      seed = Array.isArray(parsedSeed) ? parsedSeed : parsedSeed.documents;
      for (const doc of seed) {
        parseCollectionPath(doc.collection);
        if (doc.id) parseDocumentPath(`${doc.collection}/${doc.id}`);
      }
    }

    // Bindings
    const bindings: BundledStarterBinding[] = [];
    if (manifest.bindings) {
      for (const [name, spec] of Object.entries(manifest.bindings)) {
        const srcPath = join(projectDir, spec.source);
        if (!existsFile(srcPath)) {
          throw new Error(`Starter '${meta.slug}' binding '${name}' missing source '${spec.source}'.`);
        }
        watchFiles.push(srcPath);
        bindings.push({
          name,
          description: spec.description,
          source: readFileSync(srcPath, "utf8"),
        });
      }
      bindings.sort((a, b) => a.name.localeCompare(b.name));
    }

    // APIs
    const apis = loadStarterApis(projectDir, manifest, watchFiles);

    // Pages
    const pagesCfg = manifest.pages;
    const pagesDir = join(projectDir, pagesCfg?.dir ?? DEFAULT_PAGES_DIR);
    const pages: BundledStarterPage[] = [];
    if (existsDir(pagesDir)) {
      for (const filePath of walkFiles(pagesDir)) {
        watchFiles.push(filePath);
        const rel = relative(pagesDir, filePath).split("\\").join("/");
        const route = `/${rel}`;
        const override = pagesCfg?.routes?.[route] ?? (route === "/index.html" ? pagesCfg?.routes?.["/"] : undefined);
        const contentType = override?.contentType ?? inferMime(rel).type;
        const body = readFileSync(filePath, "utf8");
        const html = isHtmlPage({ contentType, route });
        if (html) {
          const lint = lintPageHtml(body);
          if (!lint.valid) {
            throw new Error(
              `Starter '${meta.slug}' page '${route}' failed HTML lint: ${lint.errors.map((e) => e.message).join("; ")}`,
            );
          }
          if (!body.includes("/__flamingo/ui.css") || !body.includes("/__flamingo/ui.js")) {
            throw new Error(
              `Starter '${meta.slug}' HTML page '${route}' must include /__flamingo/ui.css and /__flamingo/ui.js.`,
            );
          }
        }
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
    }

    starters.push({
      slug: meta.slug,
      dirName: entry.name,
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
  return { starters, watchFiles };
}

export function toStarterSummary(starter: BundledStarter): BundledStarterSummary {
  return {
    slug: starter.slug,
    title: starter.title,
    summary: starter.summary,
    category: starter.category,
    order: starter.order,
    highlights: starter.highlights,
    requiresConnections: starter.requiresConnections,
    hasBindings: starter.bindings.length > 0,
    hasSite: starter.pages.length > 0,
  };
}

/**
 * Vite plugin mirroring `codeCompiler()`: validates every built-in starter under `examples/`
 * at build time, exposes `virtual:flamingo-starters` (full bundles) and
 * `virtual:flamingo-starters-meta` (client-safe metadata summaries), and watches starter files
 * during dev.
 */
export function startersBundle(options: { examplesDir?: string } = {}): {
  name: string;
  buildStart(this: { addWatchFile?: (id: string) => void }): void;
  resolveId(id: string): string | null;
  load(this: { addWatchFile?: (id: string) => void }, id: string): string | null;
} {
  const examplesDir = options.examplesDir ?? DEFAULT_EXAMPLES_DIR;
  let cached: { starters: BundledStarter[]; watchFiles: string[] } | null = null;

  const ensureLoaded = (ctx?: { addWatchFile?: (id: string) => void }) => {
    cached = collectStartersFromDisk(examplesDir);
    if (ctx?.addWatchFile) {
      for (const file of cached.watchFiles) {
        ctx.addWatchFile(file);
      }
    }
    return cached;
  };

  return {
    name: "flamingo:starters-bundle",
    buildStart() {
      ensureLoaded(this);
    },
    resolveId(id: string) {
      if (id === VIRTUAL_STARTERS_ID) return RESOLVED_VIRTUAL_STARTERS_ID;
      if (id === VIRTUAL_STARTERS_META_ID) return RESOLVED_VIRTUAL_STARTERS_META_ID;
      return null;
    },
    load(id: string) {
      if (id === RESOLVED_VIRTUAL_STARTERS_ID) {
        const { starters } = ensureLoaded(this);
        const summaries = starters.map(toStarterSummary);
        return [
          `export const STARTERS = ${JSON.stringify(starters)};`,
          `export const STARTER_SUMMARIES = ${JSON.stringify(summaries)};`,
          "",
        ].join("\n");
      }
      if (id === RESOLVED_VIRTUAL_STARTERS_META_ID) {
        const { starters } = ensureLoaded(this);
        const summaries = starters.map(toStarterSummary);
        return `export const STARTER_SUMMARIES = ${JSON.stringify(summaries)};\n`;
      }
      return null;
    },
  };
}
