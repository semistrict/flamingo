import type { CompiledSite, CompiledSiteModule, SiteAppDescriptor, SiteError, SiteSource } from "@flamingo/protocol";
import { entryConflicts, findSiteAppEntry } from "./entry.ts";
import { followImports, importedPackages } from "./graph.ts";
import { refuseImport } from "./import-rules.ts";
import { isCompiled, normalizeSiteDir, projectPath } from "./paths.ts";

/**
 * What compiles a site's modules: the server's compiler isolate, or the same wasm in Node.js
 * (`@flamingo/code-compiler/node`).
 */
export interface SiteCompiler {
  /** `files`, modules of the site whose files are `allPaths`, as the JavaScript to serve in their place. */
  compileSite(files: SiteSource[], allPaths: string[]): CompiledSite | Promise<CompiledSite>;
}

interface SiteAppOptions {
  compiler: SiteCompiler;
  /** The site's directory in the project (`site.dir`), which errors name files from. */
  dir?: string;
  /** `site.spa` in `flamingo.jsonc`. An app answers every route itself, so `false` is refused. */
  spa?: boolean;
}

export interface SiteAppInput extends SiteAppOptions {
  /** Every file of the site, by its path within it (`app.jsx`), without a leading slash. */
  files: ReadonlyMap<string, Uint8Array>;
}

export interface SiteAppSources extends SiteAppOptions {
  /** Every file of the site, by its path within it (`app.jsx`), without a leading slash. */
  paths: ReadonlySet<string>;
  /** Asked only for modules, never for images and other files that can be large. */
  read(path: string): Uint8Array | Promise<Uint8Array>;
}

/** By file and place, at least one. */
interface SiteAppFailure {
  ok: false;
  errors: SiteError[];
}

export type SiteAppResult =
  | {
      ok: true;
      /** Every file to serve, by the same paths: modules compiled, all others as they were. */
      files: Map<string, Uint8Array>;
      app: SiteAppDescriptor;
    }
  | SiteAppFailure;

export type CompiledSiteApp =
  | {
      ok: true;
      /** The JavaScript to serve at the path of each file that is compiled. All others are served as they are. */
      modules: Map<string, Uint8Array>;
      app: SiteAppDescriptor;
    }
  | SiteAppFailure;

/** The most the modules of an app may hold together: what one call of a compiler isolate can take with ease. */
export const MAX_SITE_APP_SOURCE_BYTES = 8 * 1024 * 1024;

/** {@link compileSiteApp}, for a site whose files are in memory. */
export async function buildSiteApp({ files, ...options }: SiteAppInput): Promise<SiteAppResult> {
  const compiled = await compileSiteApp({ ...options, paths: new Set(files.keys()), read: (path) => files.get(path)! });
  if (!compiled.ok) return compiled;
  return { ok: true, files: new Map([...files, ...compiled.modules]), app: compiled.app };
}

/**
 * Compiles the app of a site that has an entry ({@link findSiteAppEntry}): compiles its modules,
 * follows the imports from the entry, and checks that a page can load every one. Modules the app
 * does not reach are compiled too, but what they import is not checked.
 */
export async function compileSiteApp({ paths, read, compiler, dir = "site", spa }: SiteAppSources): Promise<CompiledSiteApp> {
  const siteDir = normalizeSiteDir(dir);
  const entry = findSiteAppEntry(paths);
  if (!entry) {
    return { ok: false, errors: [{ path: projectPath(siteDir, "app.jsx"), message: "This site has no app.jsx, app.tsx or app.mdx, so it is no app." }] };
  }

  const conflicts = entryConflicts(paths, entry, siteDir);
  if (spa === false) conflicts.push(SPA_IS_ALWAYS_ON);
  const sources = new ModuleSources(read);
  const { modules, errors } = await compileModules(paths, sources, entry, compiler);
  if (sources.tooLarge) return { ok: false, errors: [tooLarge(projectPath(siteDir, sources.largest))] };

  const graph = followImports(entry, modules);
  const found: SiteError[] = [
    ...conflicts,
    ...errors.map((error) => ({ ...error, path: projectPath(siteDir, error.path) })),
    ...[...graph.modules, ...graph.later].flatMap((path) => importErrors(modules.get(path), paths, siteDir)),
  ];
  if (modules.get(entry)?.hasDefaultExport === false) {
    found.push({
      path: projectPath(siteDir, entry),
      message: `${entry} has no default export, and that is the component Flamingo renders.`,
      hint: "Write 'export default' before the app's component.",
    });
  }
  if (found.length > 0) return { ok: false, errors: found.sort(byPlace) };

  const encoder = new TextEncoder();
  const packages = importedPackages(graph, modules);
  const compiled = [...modules.values()].filter(({ path }) => isCompiled(path));
  return {
    ok: true,
    modules: new Map(compiled.map(({ path, js }) => [path, encoder.encode(js)])),
    app: { entry, modules: graph.modules, styles: graph.styles, ...(packages ? { packages } : {}) },
  };
}

const SPA_IS_ALWAYS_ON: SiteError = {
  path: "flamingo.jsonc",
  message: "'site.spa' is false, but an app answers every route that no file does.",
  hint: "Remove 'spa' from 'site'.",
};

function tooLarge(largest: string): SiteError {
  return {
    path: largest,
    message: `The modules of this site hold more than ${MAX_SITE_APP_SOURCE_BYTES / 1024 / 1024} MB together, which is the most Flamingo compiles. This is the largest.`,
    hint: "Keep data in the site's records, and name files that are not the site's in 'site.ignore' of flamingo.jsonc.",
  };
}

/** Reads modules until they are more than can be compiled. */
class ModuleSources {
  readonly #read: SiteAppSources["read"];
  readonly #decoder = new TextDecoder();
  #bytes = 0;
  #largest = { path: "", bytes: -1 };

  constructor(read: SiteAppSources["read"]) {
    this.#read = read;
  }

  get tooLarge(): boolean {
    return this.#bytes > MAX_SITE_APP_SOURCE_BYTES;
  }

  get largest(): string {
    return this.#largest.path;
  }

  /** The texts of `paths`, or of the first ones when all are too large. */
  async take(paths: readonly string[]): Promise<SiteSource[]> {
    const sources: SiteSource[] = [];
    for (const path of paths) {
      const content = await this.#read(path);
      this.#bytes += content.byteLength;
      if (content.byteLength > this.#largest.bytes) this.#largest = { path, bytes: content.byteLength };
      if (this.tooLarge) break;
      sources.push({ path, source: this.#decoder.decode(content) });
    }
    return sources;
  }
}

/**
 * Compiles every module that needs it in one call. JavaScript that is served as it is written is
 * read only when the app reaches it, which takes another call for each step of that.
 */
async function compileModules(paths: ReadonlySet<string>, sources: ModuleSources, entry: string, compiler: SiteCompiler) {
  const allPaths = [...paths];
  const modules = new Map<string, CompiledSiteModule>();
  const errors: CompiledSite["errors"] = [];
  const asked = new Set<string>();

  let next = allPaths.filter(isCompiled);
  while (next.length > 0) {
    const files = await sources.take(next);
    if (sources.tooLarge) break;
    const compiled = await compiler.compileSite(files, allPaths);
    for (const module of compiled.modules) modules.set(module.path, module);
    errors.push(...compiled.errors);
    for (const path of next) asked.add(path);

    const graph = followImports(entry, modules);
    next = [...graph.modules, ...graph.later].filter((path) => paths.has(path) && !asked.has(path) && !path.endsWith(".d.ts"));
  }
  return { modules, errors };
}

function importErrors(module: CompiledSiteModule | undefined, paths: ReadonlySet<string>, dir: string): SiteError[] {
  if (!module) return [];
  return module.imports.flatMap((imported) => {
    const refusal = refuseImport(imported, { importer: module.path, paths, dir });
    return refusal ? [{ path: projectPath(dir, module.path), line: imported.line, column: imported.column, ...refusal }] : [];
  });
}

function byPlace(a: SiteError, b: SiteError): number {
  if (a.path !== b.path) return a.path < b.path ? -1 : 1;
  return (a.line ?? 0) - (b.line ?? 0) || (a.column ?? 0) - (b.column ?? 0);
}
