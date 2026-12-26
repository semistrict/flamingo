import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { APP_ENTRY_NAMES, entryConflicts, findSiteAppEntry, hasFileRoutes, isDocument, isRootRoute, normalizeSiteDir, projectPath } from "@flamingo/core";
import type { SiteAppDescriptor, SiteError } from "@flamingo/protocol";
import type { InlineConfig, Rolldown } from "vite";
import { describeApp } from "./descriptor.ts";
import { siteErrors } from "./errors.ts";
import { siteImports } from "./imports.ts";
import { inProduction } from "./production.ts";
import { ROUTES_APP, viteConfig } from "./project.ts";
import type { BuildTools } from "./tools.ts";

export interface SiteAppBuildInput {
  /** The directory that holds the site's files. */
  siteDir: string;
  /** Every file of the site, by its path within it, without those that a site leaves out. */
  paths: ReadonlySet<string>;
  tools: BuildTools;
  /** What the project calls the directory (`site.dir`), which errors name files from. */
  dir?: string;
  /** `site.spa` in `flamingo.jsonc`. An app answers every route itself, so `false` is refused. */
  spa?: boolean;
  /** Where to write the routes made from `routes/`, for an editor to read their types. */
  routeTree?: string;
}

export interface BuiltSiteApp {
  ok: true;
  /** What Vite made. The site's other files are served beside it, as they are. */
  files: Map<string, Uint8Array<ArrayBuffer>>;
  app: SiteAppDescriptor;
}

export type SiteAppBuild = BuiltSiteApp | { ok: false; errors: SiteError[] };

type Vite = typeof import("vite");

/**
 * Builds the app of a site that has an entry ({@link findSiteAppEntry}): with Vite, in the project that
 * `flamingo eject` would write, of which nothing shows in the site's own. React and `flamingo/*` are
 * left out, unlike in an ejected site: pages get the ones Flamingo has, which all sites share.
 */
export async function buildSiteApp({ siteDir, paths, tools, dir: siteDirName = "site", spa, routeTree }: SiteAppBuildInput): Promise<SiteAppBuild> {
  const dir = normalizeSiteDir(siteDirName);
  const entry = findSiteAppEntry(paths);
  if (!entry) {
    return { ok: false, errors: [{ path: projectPath(dir, "app.jsx"), message: `This site has no ${APP_ENTRY_NAMES}, so it is no app.` }] };
  }
  const conflicts = entryConflicts(paths, entry, dir);
  if (spa === false) conflicts.push(SPA_IS_ALWAYS_ON);
  if (conflicts.length > 0) return { ok: false, errors: conflicts };

  // Not beside the tools: a coding agent's sandbox may let it read those, and write only here.
  const work = await mkdtemp(join(await realpath(tmpdir()), "flamingo-build-"));
  try {
    await symlink(join(tools.dir, "node_modules"), join(work, "node_modules"), "junction");
    // Rolldown names files by where they really are.
    const site = await realpath(siteDir);
    const input = join(work, "app.jsx");
    const config = join(work, "vite.config.mjs");
    // A project's own is for editors, and extends types that are not in Git.
    const tsconfig = join(work, "tsconfig.json");
    const tree = hasFileRoutes(paths) ? await placeForRoutes(routeTree ?? join(work, "routeTree.gen.ts")) : null;
    await writeFile(input, entryModule(site, entry));
    await writeFile(tsconfig, "{}");
    await writeFile(config, viteConfig({ siteDir: site, outDir: join(work, "out"), hasDocuments: [...paths].some(isDocument), routeTree: tree }));

    const imports = siteImports({ site, dir, paths, own: [work, ...(tree ? [tree] : [])] });
    let output: Rolldown.RolldownOutput;
    try {
      const { build } = await loadVite(tools);
      const settings: InlineConfig = {
        configFile: config,
        // The other ways write a copy of it among the tools first.
        configLoader: "native",
        logLevel: "silent",
        tsconfig,
        envDir: false,
        // Files that are not compiled are served from where they are.
        publicDir: false,
        plugins: [imports.plugin],
        build: { write: false, rolldownOptions: { input, preserveEntrySignatures: "strict" } },
      };
      output = (await inProduction(() => build(settings))) as Rolldown.RolldownOutput;
    } catch (err) {
      const errors = [...imports.errors, ...(await siteErrors(err, { site, dir }))];
      return { ok: false, errors: errors.sort(byPlace) };
    }
    if (imports.errors.length > 0) return { ok: false, errors: imports.errors.sort(byPlace) };

    const encoder = new TextEncoder();
    return {
      ok: true,
      files: new Map(output.output.map((file) => [file.fileName, bytesOf(file.type === "chunk" ? file.code : file.source, encoder)])),
      app: describeApp(output.output),
    };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

/** `routeTree` by where it really is, as the site is: it names the files of the site from there. */
async function placeForRoutes(routeTree: string): Promise<string> {
  await mkdir(dirname(routeTree), { recursive: true });
  return join(await realpath(dirname(routeTree)), basename(routeTree));
}

/** What the page loads: the component to show, as its default export. */
function entryModule(site: string, entry: string): string {
  if (isRootRoute(entry)) return ROUTES_APP;
  const file = JSON.stringify(join(site, entry));
  if (isDocument(entry)) return `import { documentPage } from "flamingo/mdx";\nimport App from ${file};\nexport default documentPage(App);\n`;
  return `export { default } from ${file};\n`;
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
