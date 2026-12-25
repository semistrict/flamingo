import { readdir, readFile } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { isDocument } from "@flamingo/core";
import { FlamingoError } from "@flamingo/protocol";
import { setJsoncValue } from "../project/edit-jsonc.ts";
import { deriveProjectSiteName } from "../project/site-name.ts";
import type { EjectableProject } from "./checks.ts";
import { BUILD_COMMAND, DEV_SETTINGS, entryModule, gitignoreWith, indexHtml, packageJson, viteConfig } from "./files.ts";
import { standaloneTsconfig } from "./tsconfig.ts";

/** A file that eject writes. */
export interface EjectedFile {
  /** From the project's directory, with forward slashes. */
  path: string;
  /** Whether it is new, or one of the project's own that changes. */
  change: "create" | "edit";
  content: string;
}

/** Everything that ejecting `project` writes. No file of the app is among it. */
export async function planEject(project: EjectableProject): Promise<EjectedFile[]> {
  const { dir, manifest, manifestFile, siteDir, entry } = project;
  const [atTop, inSite] = await Promise.all([readdir(dir), readdir(join(dir, siteDir))]);
  const hasDocuments = (await readdir(join(dir, siteDir), { recursive: true })).some(isDocument);
  const read = (path: string) => readFile(join(dir, path), "utf8");
  const tsconfig = atTop.includes("tsconfig.json") ? standaloneTsconfig(await read("tsconfig.json"), siteDir) : null;

  const extension = isDocument(entry) ? ".jsx" : extname(entry);
  const main = `${freeName("main", inSite.map((name) => basename(name, extname(name))))}${extension}`;
  const outDir = freeName("dist", atTop);

  const created = {
    "package.json": packageJson({ isTypeScript: extension === ".tsx" || tsconfig !== null, hasDocuments }),
    "vite.config.js": viteConfig({ siteDir, outDir, hasDocuments }),
    [`${siteDir}/index.html`]: indexHtml({ title: manifest.name ?? deriveProjectSiteName(dir), entryModule: main }),
    [`${siteDir}/${main}`]: entryModule(entry),
  };
  const taken = atTop.find((name) => /^vite\.config\.[cm]?[jt]s$/.test(name));
  if (taken) {
    throw new FlamingoError("INVALID_QUERY", `This project already has a ${taken}, and eject writes a vite.config.js.`, {
      hint: "Delete it, commit that and run eject again. What it holds can go into the new one afterwards.",
    });
  }

  const gitignore = gitignoreWith(atTop.includes(".gitignore") ? await read(".gitignore") : "", ["node_modules", outDir]);
  const edited = {
    [manifestFile]: ejectedManifest(await read(manifestFile), outDir),
    ...(gitignore !== null ? { ".gitignore": gitignore } : {}),
    ...(tsconfig !== null ? { "tsconfig.json": tsconfig } : {}),
  };
  return Object.entries({ ...created, ...edited }).map(([path, content]) => ({
    path,
    change: path in created || !atTop.includes(path) ? "create" : "edit",
    content,
  }));
}

function ejectedManifest(text: string, outDir: string): string {
  const settings: [path: string[], value: string][] = [
    [["site", "dir"], outDir],
    [["site", "build"], BUILD_COMMAND],
    [["dev", "command"], DEV_SETTINGS.command],
    [["dev", "upstream"], DEV_SETTINGS.upstream],
  ];
  return settings.reduce((edited, [path, value]) => setJsoncValue(edited, path, value), text);
}

/** `name`, or with a number after it when that is taken. */
function freeName(name: string, taken: readonly string[]): string {
  const isTaken = (candidate: string) => taken.some((other) => other.toLowerCase() === candidate);
  let candidate = name;
  for (let number = 2; isTaken(candidate); number++) candidate = `${name}-${number}`;
  return candidate;
}
