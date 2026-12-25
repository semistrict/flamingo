import { nodeSiteCompiler } from "@flamingo/code-compiler/node";
import { compileSiteApp, findSiteAppEntry } from "@flamingo/core";
import { DEFAULT_SITE_DIR, FlamingoError, formatSiteError, type SiteAppDescriptor, type SiteError } from "@flamingo/protocol";
import { readProjectManifestOnly } from "./build.ts";
import { loadProject } from "./load.ts";
import { collectSiteFiles, type SiteFile } from "./site-files.ts";
import type { LoadedProject } from "./types.ts";

/** A site's app, compiled as the server compiles the one in a commit pushed to it. */
export interface CompiledProjectApp {
  /** Every file to serve: modules compiled, all others as they were. */
  files: SiteFile[];
  app: SiteAppDescriptor;
}

/**
 * Compile the app among `files`, the project's site directory; null when the site is no app. What
 * `site.build` wrote is none, whatever it is called: that is served as it is.
 */
export async function compileProjectApp(
  { manifest: { site } }: Pick<LoadedProject, "manifest">,
  files: readonly SiteFile[],
): Promise<CompiledProjectApp | null> {
  const contents = new Map(files.map(({ path, bytes }) => [path, bytes]));
  if (site?.build || !findSiteAppEntry(contents.keys())) return null;
  const compiled = await compileSiteApp({
    paths: new Set(contents.keys()),
    read: (path) => contents.get(path)!,
    compiler: nodeSiteCompiler(),
    dir: site?.dir ?? DEFAULT_SITE_DIR,
    spa: site?.spa,
  });
  if (!compiled.ok) throw doesNotCompile(compiled.errors);
  return {
    files: files.map(({ path, bytes }) => ({ path, bytes: new Uint8Array(compiled.modules.get(path) ?? bytes) })),
    app: compiled.app,
  };
}

/** Refuse the project in `projectDir` if the server would refuse its app, before anything is sent. */
export async function requireCompilingApp(projectDir: string): Promise<void> {
  // What `site.build` writes is no app, and may not be there yet.
  if ((await readProjectManifestOnly(projectDir))?.manifest.site?.build) return;
  const project = await loadProject(projectDir);
  const { dir, siteDir, manifest } = project;
  if (siteDir) await compileProjectApp(project, await collectSiteFiles({ dir, siteDir, ignore: manifest.site?.ignore }));
}

function doesNotCompile(errors: readonly SiteError[]): FlamingoError {
  return new FlamingoError("INVALID_QUERY", `The site's app does not compile:\n${listSiteErrors(errors)}`, {
    hint: "Fix what is listed and run this again. `npx @semistrict/flamingo dev` shows each error as you save.",
  });
}

/** One line for each error. */
export function listSiteErrors(errors: readonly SiteError[]): string {
  return errors.map((error) => `  ${formatSiteError(error)}`).join("\n");
}
