import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { APP_ENTRY_NAMES, entryConflicts, findSiteAppEntry, normalizeSiteDir, projectPath } from "@flamingo/core";
import type { SiteAppDescriptor, SiteError } from "@flamingo/protocol";
import type { InlineConfig, Rolldown } from "vite";
import { describeApp } from "./descriptor.ts";
import { siteErrors } from "./errors.ts";
import { bindingFiles, copyProject } from "./files.ts";
import { siteImports } from "./imports.ts";
import { inProduction } from "./production.ts";
import { exportModule } from "./project/modules.ts";
import { projectOf } from "./project/project.ts";
import type { BuildTools } from "./tools.ts";
import { typeErrors } from "./types.ts";

export interface SiteAppBuildInput {
  /** The project's directory. */
  projectDir: string;
  /** The site's directory in it (`site.dir`). */
  dir: string;
  /** Every file of the site, by its path within it, without those that a site leaves out. */
  paths: ReadonlySet<string>;
  tools: BuildTools;
  /** `site.spa` in `flamingo.jsonc`. An app answers every route itself, so `false` is refused. */
  spa?: boolean;
  /** Whether to have TypeScript check a site written in it, once it is built. Editors do that as people write. */
  checksTypes?: boolean;
}

export interface BuiltSiteApp {
  ok: true;
  /** What Vite made. The site's other files are served beside it, as they are. */
  files: Map<string, Uint8Array<ArrayBuffer>>;
  app: SiteAppDescriptor;
}

export type SiteAppBuild = (BuiltSiteApp | { ok: false; errors: SiteError[] }) & {
  /** Files outside the site that the app imports, or would if they were there: absolute paths. */
  beside: ReadonlySet<string>;
  /** The routes made from the names of the pages, as a module at the top of the project; null when it has none. */
  routeTree: string | null;
};

type Vite = typeof import("vite");

/** The module that the page loads, among files that are never copied. */
const PAGE_ENTRY = ".flamingo/app.js";

/**
 * Builds the app of a site that has an entry ({@link findSiteAppEntry}) as `flamingo eject` and then
 * `pnpm build` would, in a temporary copy of the project. All that differs is what the page loads:
 * React and `flamingo/*` are left out, since pages get the ones Flamingo has, which all sites share, and
 * Flamingo mounts what the module of the page exports.
 */
export async function buildSiteApp({ projectDir, dir, paths, tools, spa, checksTypes = false }: SiteAppBuildInput): Promise<SiteAppBuild> {
  const siteDir = normalizeSiteDir(dir);
  const entry = findSiteAppEntry(paths);
  const refused = (errors: SiteError[]): SiteAppBuild => ({ ok: false, beside: new Set(), routeTree: null, errors });
  if (!entry) return refused([{ path: projectPath(siteDir, "index.tsx"), message: `This site has none of ${APP_ENTRY_NAMES}, so it is no app.` }]);
  const conflicts = entryConflicts(paths, entry, siteDir);
  if (spa === false) conflicts.push(SPA_IS_ALWAYS_ON);
  if (conflicts.length > 0) return refused(conflicts);

  // Not beside the tools: a coding agent's sandbox may let it read those, and write only here.
  const work = await mkdtemp(join(await realpath(tmpdir()), "flamingo-build-"));
  try {
    const project = await projectOf({ projectDir, siteDir, paths, entry, title: basename(projectDir) });
    const written = { ...project.files, [PAGE_ENTRY]: exportModule(`../${project.app}`) };
    await copyProject({ from: projectDir, to: work, files: [...project.importable, ...(checksTypes && project.isTypeScript ? await bindingFiles(projectDir) : [])] });
    await Promise.all(Object.entries(written).map(([path, text]) => writeInto(work, path, text)));
    await symlink(join(tools.dir, "node_modules"), join(work, "node_modules"), "junction");

    const routeTree = project.routeTree && join(work, project.routeTree);
    const own = [...Object.keys(written).map((path) => join(work, path)), ...(routeTree ? [routeTree] : [])];
    const imports = siteImports({ project: work, dir: siteDir, files: project.importable, own });
    const result = async (outcome: { errors: SiteError[] } | Omit<BuiltSiteApp, "ok">): Promise<SiteAppBuild> => ({
      ...("errors" in outcome ? { ok: false, errors: outcome.errors.sort(byPlace) } : { ok: true, ...outcome }),
      beside: new Set([...imports.beside].map((path) => join(projectDir, path))),
      routeTree: routeTree && (await readFile(routeTree, "utf8").catch(() => null)),
    });

    let output: Rolldown.RolldownOutput;
    try {
      const { build } = await loadVite(tools);
      const settings: InlineConfig = {
        configFile: join(work, "vite.config.js"),
        // The other ways write a copy of it among the tools first.
        configLoader: "native",
        logLevel: "silent",
        envDir: false,
        // Files that are not compiled are served from where they are.
        publicDir: false,
        plugins: [imports.plugin],
        build: { write: false, rolldownOptions: { input: join(work, PAGE_ENTRY), preserveEntrySignatures: "strict" } },
      };
      output = (await inProduction(() => build(settings))) as Rolldown.RolldownOutput;
    } catch (err) {
      return result({ errors: [...imports.errors, ...(await siteErrors(err, { project: work, own }))] });
    }
    // What is refused has no types either, and would be listed twice.
    const errors = imports.errors.length === 0 && checksTypes && project.isTypeScript ? await typeErrors(work, tools) : imports.errors;
    if (errors.length > 0) return result({ errors });

    const encoder = new TextEncoder();
    return result({
      files: new Map(output.output.map((file) => [file.fileName, bytesOf(file.type === "chunk" ? file.code : file.source, encoder)])),
      app: describeApp(output.output),
    });
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

async function writeInto(dir: string, path: string, text: string): Promise<void> {
  const file = join(dir, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, text);
}

const loaded = new Map<string, Promise<Vite>>();

/** Vite, which takes a tenth of a second to load, and is not there before the tools are installed. */
function loadVite({ dir }: BuildTools): Promise<Vite> {
  let vite = loaded.get(dir);
  if (!vite) {
    const file = createRequire(join(dir, "package.json")).resolve("vite");
    vite = import(pathToFileURL(file).href) as Promise<Vite>;
    loaded.set(dir, vite);
  }
  return vite;
}

const bytesOf = (content: string | Uint8Array, encoder: TextEncoder) => (typeof content === "string" ? encoder.encode(content) : new Uint8Array(content));

const SPA_IS_ALWAYS_ON: SiteError = {
  path: "flamingo.jsonc",
  message: "'site.spa' is false, but an app answers every route that no file does.",
  hint: "Remove 'spa' from 'site'.",
};

function byPlace(a: SiteError, b: SiteError): number {
  if (a.path !== b.path) return a.path < b.path ? -1 : 1;
  return (a.line ?? 0) - (b.line ?? 0) || (a.column ?? 0) - (b.column ?? 0);
}
