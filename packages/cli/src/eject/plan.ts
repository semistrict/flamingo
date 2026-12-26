import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { FlamingoError } from "@flamingo/protocol";
import { projectOf, setJsoncValue } from "@flamingo/site-build/project";
import { deriveProjectSiteName } from "../project/site-name.ts";
import type { EjectableProject } from "./checks.ts";

/** A file that eject writes. */
export interface EjectedFile {
  /** From the project's directory, with forward slashes. */
  path: string;
  /** Whether it is new, or one of the project's own that changes. */
  change: "create" | "edit";
  content: string;
}

const DEV_PORT = 5173;

/** What `flamingo.jsonc` says from then on. `flamingo dev` runs the command, and shows what is at `upstream`. */
const settingsFor = (outDir: string): [path: string[], value: string][] => [
  [["site", "dir"], outDir],
  [["site", "build"], "pnpm build"],
  [["dev", "command"], `pnpm dev --port ${DEV_PORT} --strictPort`],
  [["dev", "upstream"], `http://localhost:${DEV_PORT}`],
];

/** Everything that ejecting `project` writes: the project that builds it, and what the rest of it has to know of that. */
export async function planEject({ dir, manifest, manifestFile, siteDir, paths, entry }: EjectableProject): Promise<EjectedFile[]> {
  const atTop = await readdir(dir);
  const taken = atTop.find((name) => /^vite\.config\.[cm]?[jt]s$/.test(name));
  if (taken) {
    throw new FlamingoError("INVALID_QUERY", `This project already has a ${taken}, and eject writes a vite.config.js.`, {
      hint: "Delete it, commit that and run eject again. What it holds can go into the new one afterwards.",
    });
  }
  const read = (path: string) => readFile(join(dir, path), "utf8");
  const { files, outDir } = await projectOf({ projectDir: dir, siteDir, paths, entry, title: manifest.name ?? deriveProjectSiteName(dir) });
  const gitignore = gitignoreWith(atTop.includes(".gitignore") ? await read(".gitignore") : "", ["node_modules", outDir]);
  const settings = settingsFor(outDir).reduce((text, [path, value]) => setJsoncValue(text, path, value), await read(manifestFile));
  return Object.entries({ ...files, [manifestFile]: settings, ...(gitignore !== null ? { ".gitignore": gitignore } : {}) }).map(([path, content]) => ({
    path,
    change: atTop.includes(path) ? "edit" : "create",
    content,
  }));
}

/** `.gitignore` with `directories` in it, or null when it has them already. */
function gitignoreWith(text: string, directories: readonly string[]): string | null {
  const ignored = new Set(text.split(/\r?\n/).map((line) => line.trim().replace(/^\/|\/$/g, "")));
  const missing = directories.filter((directory) => !ignored.has(directory));
  if (missing.length === 0) return null;
  const start = text === "" || text.endsWith("\n") ? text : `${text}\n`;
  return `${start}${missing.map((directory) => `${directory}/\n`).join("")}`;
}
