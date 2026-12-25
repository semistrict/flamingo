import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { FlamingoError, PROJECT_MANIFEST_FILENAME } from "@flamingo/protocol";
import { readProjectManifestOnly } from "./build.ts";

/** What `flamingo init` makes when asked for nothing else, and with `--no-site`. */
export const DEFAULT_TEMPLATE = "app";
export const NO_SITE_TEMPLATE = "data";

export interface ProjectTemplate {
  name: string;
  description: string;
}

export interface TemplateFile {
  /** Relative to the project, with `/` between its parts. */
  path: string;
  content: string;
}

/**
 * The directories whose subdirectories are templates, each a whole project. The npm package has them
 * all in one beside the CLI; in the source repository they are the starters and the examples.
 */
function templateRoots(): string[] {
  const packaged = fileURLToPath(new URL("./templates", import.meta.url));
  if (existsSync(packaged)) return [packaged];
  return ["../../templates", "../../../../examples"].map((path) => fileURLToPath(new URL(path, import.meta.url)));
}

/** Where each template is, by name. Not every example is a project, and only those that are can start one. */
export async function templateDirs(): Promise<Map<string, string>> {
  const dirs = new Map<string, string>();
  for (const root of templateRoots()) {
    for (const entry of await readdir(root, { withFileTypes: true })) {
      const dir = join(root, entry.name);
      if (entry.isDirectory() && existsSync(join(dir, PROJECT_MANIFEST_FILENAME))) dirs.set(entry.name, dir);
    }
  }
  return dirs;
}

/** Every template with its line of description, starters first. */
export async function listTemplates(): Promise<ProjectTemplate[]> {
  const templates = await Promise.all(
    [...(await templateDirs())].map(async ([name, dir]) => ({
      name,
      description: (await readProjectManifestOnly(dir))?.manifest.description ?? "",
    })),
  );
  const starters = [DEFAULT_TEMPLATE, "page", NO_SITE_TEMPLATE];
  const rank = ({ name }: ProjectTemplate) => (starters.includes(name) ? starters.indexOf(name) : starters.length);
  return templates.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
}

/** The files of a new project called `projectName`, made from the template `name`. */
export async function readTemplate(name: string, projectName: string): Promise<TemplateFile[]> {
  const dirs = await templateDirs();
  const dir = dirs.get(name);
  if (!dir) {
    throw new FlamingoError("NOT_FOUND", `There is no project template '${name}'.`, {
      details: { template: name, templates: [...dirs.keys()] },
      hint: "Run 'npx @semistrict/flamingo init --list-templates' to see them.",
    });
  }
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  const files = await Promise.all(
    entries
      .filter((entry) => entry.isFile() && !entry.name.startsWith("."))
      .map(async (entry) => {
        const file = join(entry.parentPath, entry.name);
        const path = relative(dir, file).split(sep).join("/");
        const content = await readFile(file, "utf8");
        return { path, content: path === PROJECT_MANIFEST_FILENAME ? renameManifest(content, projectName) : content };
      }),
  );
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

/** The template's manifest as the project's own, its comments kept. The description was the template's. */
function renameManifest(manifest: string, projectName: string): string {
  return manifest
    .replace(/^ {2}"name": .*$/m, () => `  "name": ${JSON.stringify(projectName)},`)
    .replace(/^ {2}"description": .*\n/m, "");
}
