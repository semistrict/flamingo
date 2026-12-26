import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { onTestFinished } from "vitest";
import { buildSiteApp, buildTools, type BuiltSiteApp, type SiteAppBuild, type SiteAppBuildInput } from "../src/index.ts";

type Options = Partial<Omit<SiteAppBuildInput, "siteDir" | "paths">>;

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

export async function buildDirectory(siteDir: string, options: Options = {}): Promise<SiteAppBuild> {
  const entries = await readdir(siteDir, { recursive: true, withFileTypes: true });
  const files = entries.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name).slice(siteDir.length + 1));
  return buildSiteApp({ siteDir, paths: new Set(files.map((path) => path.split(sep).join("/"))), tools: await buildTools(), ...options });
}

export async function build(files: Record<string, string>, options?: Options): Promise<SiteAppBuild> {
  return buildDirectory(await directoryOf(files), options);
}

export async function built(files: Record<string, string>, options?: Options): Promise<BuiltSiteApp> {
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
