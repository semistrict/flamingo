import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { onTestFinished } from "vitest";
import { buildSiteApp, buildTools, type BuiltSiteApp, type SiteAppBuild, type SiteAppBuildInput } from "../src/index.ts";

type Options = Partial<Omit<SiteAppBuildInput, "projectDir" | "paths">>;

/** A directory with `files`, there until the test ends. */
export async function directoryOf(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "flamingo-site-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), text);
  }
  return dir;
}

export async function buildProject(projectDir: string, { dir = "site", ...options }: Options = {}): Promise<SiteAppBuild> {
  const siteDir = join(projectDir, dir);
  const entries = await readdir(siteDir, { recursive: true, withFileTypes: true });
  const files = entries.filter((entry) => entry.isFile()).map((entry) => relative(siteDir, join(entry.parentPath, entry.name)));
  return buildSiteApp({ projectDir, dir, paths: new Set(files.map((path) => path.split(sep).join("/"))), tools: await buildTools(), ...options });
}

/** Files by their paths in the site, or in the project when those start with `@/`. */
export async function build(files: Record<string, string>, options: Options = {}): Promise<SiteAppBuild> {
  const inProject = Object.entries(files).map(([path, text]) => [path.startsWith("@/") ? path.slice(2) : join(options.dir ?? "site", path), text]);
  return buildProject(await directoryOf(Object.fromEntries(inProject)), options);
}

export async function built(files: Record<string, string>, options?: Options): Promise<Extract<SiteAppBuild, BuiltSiteApp>> {
  const result = await build(files, options);
  if (!result.ok) throw new Error(JSON.stringify(result.errors, null, 2));
  return result;
}

export async function errorsOf(files: Record<string, string>, options?: Options) {
  const result = await build(files, options);
  if (result.ok) throw new Error("It was built.");
  return result.errors;
}

export function textOf(app: BuiltSiteApp, path: string): string {
  return new TextDecoder().decode(app.files.get(path));
}
