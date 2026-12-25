import type { CompiledSite, CompiledSiteModule, SiteAppDescriptor, SiteError, SiteSource } from "@flamingo/protocol";
import { entryConflicts, findSiteAppEntry } from "./entry.ts";
import { followImports } from "./graph.ts";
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

export interface SiteAppInput {
  /** Every file of the site, by its path within it (`app.jsx`), without a leading slash. */
  files: ReadonlyMap<string, Uint8Array>;
  compiler: SiteCompiler;
  /** The site's directory in the project (`site.dir`), which errors name files from. */
  dir?: string;
}

export type SiteAppResult =
  | {
      ok: true;
      /** Every file to serve, by the same paths: modules compiled, all others as they were. */
      files: Map<string, Uint8Array>;
      app: SiteAppDescriptor;
    }
  | {
      ok: false;
      /** By file and place, at least one. */
      errors: SiteError[];
    };

/**
 * Builds the app of a site that has an entry ({@link findSiteAppEntry}): compiles its modules,
 * follows the imports from the entry, and checks that a page can load every one. Modules the app
 * does not reach are compiled too, but what they import is not checked.
 */
export async function buildSiteApp({ files, compiler, dir = "site" }: SiteAppInput): Promise<SiteAppResult> {
  const siteDir = normalizeSiteDir(dir);
  const paths = new Set(files.keys());
  const entry = findSiteAppEntry(paths);
  if (!entry) {
    return { ok: false, errors: [{ path: projectPath(siteDir, "app.jsx"), message: "This site has no app.jsx or app.tsx, so it is no app." }] };
  }

  const conflicts = entryConflicts(paths, entry, siteDir);
  const { modules, errors } = await compileModules(files, entry, compiler);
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
  const built = new Map(files);
  for (const { path, js } of modules.values()) {
    if (isCompiled(path)) built.set(path, encoder.encode(js));
  }
  return { ok: true, files: built, app: { entry, modules: graph.modules, styles: graph.styles } };
}

/**
 * Compiles every module that needs it in one call. JavaScript that is served as it is written is
 * read only when the app reaches it, which takes another call for each step of that.
 */
async function compileModules(files: ReadonlyMap<string, Uint8Array>, entry: string, compiler: SiteCompiler) {
  const allPaths = [...files.keys()];
  const decoder = new TextDecoder();
  const modules = new Map<string, CompiledSiteModule>();
  const errors: CompiledSite["errors"] = [];
  const asked = new Set<string>();

  let next = allPaths.filter(isCompiled);
  while (next.length > 0) {
    const compiled = await compiler.compileSite(
      next.map((path) => ({ path, source: decoder.decode(files.get(path)) })),
      allPaths,
    );
    for (const module of compiled.modules) modules.set(module.path, module);
    errors.push(...compiled.errors);
    for (const path of next) asked.add(path);

    const graph = followImports(entry, modules);
    next = [...graph.modules, ...graph.later].filter((path) => files.has(path) && !asked.has(path) && !path.endsWith(".d.ts"));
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
