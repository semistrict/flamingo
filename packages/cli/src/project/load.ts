import { access, readdir, readFile, stat } from "node:fs/promises";
import { basename, extname, join, relative, resolve, sep } from "node:path";
import {
  bindingDescriptionOf,
  bindingNameOf,
  DEFAULT_APIS_DIR,
  DEFAULT_BINDINGS_DIR,
  DEFAULT_RULES_FILENAME,
  DEFAULT_SEED_FILENAMES,
  DEFAULT_SITE_DIR,
  FlamingoError,
  isBindingFile,
  MAX_DOCUMENT_BYTES,
  parseBindingDefinition,
  parseCollectionPath,
  parseDocumentPath,
  parseJsonc,
  parseSeedFile,
  PROJECT_MANIFEST_FILENAME,
  PROJECT_MANIFEST_FILENAMES,
  ProjectApiSpecSchema,
  SiteProjectManifestSchema,
  type BindingDefinition,
  type ProjectApiSpec,
  type ProjectSeedDocument,
  type SiteProjectManifest,
} from "@flamingo/protocol";
import { siteDirOf } from "@flamingo/site-build";
import type { LoadedProject } from "./types.ts";

export async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/** Every file below `dir`, by its path within it, with forward slashes. None when there is no such directory. */
export async function filesIn(dir: string): Promise<Set<string>> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => []);
  return new Set(entries.filter((entry) => entry.isFile()).map((entry) => relative(dir, join(entry.parentPath, entry.name)).split(sep).join("/")));
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

function resolveProjectPath(projectDir: string, rel: string, label: string): string {
  const root = resolve(projectDir);
  const abs = resolve(root, rel);
  if (abs !== root && !abs.startsWith(`${root}${sep}`)) {
    throw new FlamingoError("INVALID_QUERY", `${label} path '${rel}' escapes project directory '${projectDir}'.`);
  }
  return abs;
}

/** Locate `flamingo.jsonc` (or `flamingo.json`) in `dir`. */
export async function findManifestPath(dir: string): Promise<string | undefined> {
  const root = resolve(dir);
  for (const name of PROJECT_MANIFEST_FILENAMES) {
    const candidate = join(root, name);
    if (await fileExists(candidate)) return candidate;
  }
  return undefined;
}

async function loadProjectRules(
  root: string,
  manifest: SiteProjectManifest,
): Promise<{ rulesPath?: string; rulesSource?: string }> {
  if (manifest.rules !== undefined) {
    const rulesPath = resolveProjectPath(root, manifest.rules, "rules");
    if (!(await fileExists(rulesPath))) {
      throw new FlamingoError("NOT_FOUND", `Rules file '${manifest.rules}' not found at '${rulesPath}'.`);
    }
    return { rulesPath, rulesSource: await readFile(rulesPath, "utf8") };
  }
  const candidate = join(root, DEFAULT_RULES_FILENAME);
  if (await fileExists(candidate)) {
    return { rulesPath: candidate, rulesSource: await readFile(candidate, "utf8") };
  }
  return {};
}

async function loadProjectSiteDir(root: string, manifest: SiteProjectManifest): Promise<string | undefined> {
  if (manifest.site?.dir !== undefined) {
    const siteDir = resolveProjectPath(root, manifest.site.dir, "site.dir");
    if (!(await isDirectory(siteDir))) {
      throw new FlamingoError("NOT_FOUND", `Site directory '${manifest.site.dir}' not found at '${siteDir}'.`);
    }
    return siteDir;
  }
  const candidate = join(root, await siteDirOf(root, manifest.site));
  if (await isDirectory(candidate)) return candidate;
  if (manifest.site) {
    throw new FlamingoError(
      "NOT_FOUND",
      `Manifest configures 'site' but directory '${DEFAULT_SITE_DIR}/' does not exist. Create it, or pages/ with an index.tsx, or set site.dir.`,
    );
  }
  return undefined;
}

async function loadProjectApis(
  root: string,
  manifest: SiteProjectManifest,
): Promise<{ apis: Record<string, ProjectApiSpec>; apisDir?: string }> {
  const apis: Record<string, ProjectApiSpec> = {};
  if (typeof manifest.apis === "object" && manifest.apis !== null) {
    for (const [id, spec] of Object.entries(manifest.apis)) {
      apis[id] = spec;
    }
    return { apis };
  }

  const dirRel = typeof manifest.apis === "string" ? manifest.apis : DEFAULT_APIS_DIR;
  const candidate = resolveProjectPath(root, dirRel, "apis");
  if (!(await isDirectory(candidate))) {
    if (typeof manifest.apis === "string") {
      throw new FlamingoError("NOT_FOUND", `APIs directory '${manifest.apis}' not found at '${candidate}'.`);
    }
    return { apis };
  }

  const entries = await readdir(candidate, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (!entry.isFile() || entry.name.startsWith(".")) continue;
    const ext = extname(entry.name).toLowerCase();
    if (ext !== ".jsonc" && ext !== ".json") continue;
    const id = entry.name.slice(0, -ext.length);
    if (!id) continue;
    const abs = join(candidate, entry.name);
    let rawApi: unknown;
    try {
      rawApi = parseJsonc(await readFile(abs, "utf8"), relative(root, abs));
    } catch (err) {
      throw new FlamingoError("INVALID_QUERY", err instanceof Error ? err.message : String(err));
    }
    const checked = ProjectApiSpecSchema.safeParse(rawApi);
    if (!checked.success) {
      const issues = checked.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
      throw new FlamingoError("INVALID_QUERY", `Invalid API spec '${relative(root, abs)}': ${issues}`);
    }
    if (id in apis) {
      throw new FlamingoError("INVALID_QUERY", `Duplicate API id '${id}' in '${dirRel}/' (both .jsonc and .json exist).`);
    }
    apis[id] = checked.data;
  }
  return { apis, apisDir: candidate };
}

async function loadProjectBindings(
  root: string,
  manifest: SiteProjectManifest,
): Promise<Record<string, BindingDefinition>> {
  const bindings: Record<string, BindingDefinition> = {};
  const declared = new Set<string>();
  for (const [name, spec] of Object.entries(manifest.bindings ?? {})) {
    const abs = resolveProjectPath(root, spec.source, `bindings.${name}.source`);
    if (!(await fileExists(abs))) {
      throw new FlamingoError("NOT_FOUND", `Binding '${name}' source file '${spec.source}' not found at '${abs}'.`);
    }
    bindings[name] = parseBindingDefinition(name, { description: spec.description, source: await readFile(abs, "utf8") });
    declared.add(abs);
  }
  // The rest of `bindings/`, as the site's Git server finds it.
  const dir = join(root, DEFAULT_BINDINGS_DIR);
  for (const file of (await readdir(dir).catch(() => [])).filter(isBindingFile).sort()) {
    const name = bindingNameOf(file);
    if (declared.has(join(dir, file)) || name in bindings) continue;
    const source = await readFile(join(dir, file), "utf8");
    bindings[name] = parseBindingDefinition(name, { description: bindingDescriptionOf(source, name), source });
  }
  return bindings;
}

async function loadProjectSeedPath(root: string, manifest: SiteProjectManifest): Promise<string | undefined> {
  if (manifest.seed !== undefined) {
    const seedPath = resolveProjectPath(root, manifest.seed, "seed");
    if (!(await fileExists(seedPath))) {
      throw new FlamingoError("NOT_FOUND", `Seed file '${manifest.seed}' not found at '${seedPath}'.`);
    }
    return seedPath;
  }
  for (const candidateName of DEFAULT_SEED_FILENAMES) {
    const candidate = join(root, candidateName);
    if (await fileExists(candidate)) return candidate;
  }
  return undefined;
}

async function loadManifest(root: string): Promise<Pick<LoadedProject, "manifest" | "manifestPath">> {
  const manifestPath = await findManifestPath(root);
  if (!manifestPath) {
    throw new FlamingoError(
      "NOT_FOUND",
      `No ${PROJECT_MANIFEST_FILENAME} (or flamingo.json) found in '${root}'.`,
      { hint: "Run 'npx @semistrict/flamingo init' to scaffold a site project or 'npx @semistrict/flamingo clone' to clone a live site." },
    );
  }

  let rawManifest: unknown;
  try {
    rawManifest = parseJsonc(await readFile(manifestPath, "utf8"), basename(manifestPath));
  } catch (err) {
    throw new FlamingoError("INVALID_QUERY", err instanceof Error ? err.message : String(err));
  }

  const parsed = SiteProjectManifestSchema.safeParse(rawManifest);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
    throw new FlamingoError("INVALID_QUERY", `Invalid ${basename(manifestPath)}: ${issues}`);
  }
  return { manifestPath, manifest: parsed.data };
}

/** The project's seed file, if it has one: also before `site.build` has made what the site serves. */
export async function findSeedFile(dir: string): Promise<string | undefined> {
  const root = resolve(dir);
  return loadProjectSeedPath(root, (await loadManifest(root)).manifest);
}

/** Load and validate an on-disk Flamingo site project directory. */
export async function loadProject(dir: string): Promise<LoadedProject> {
  const root = resolve(dir);
  const { manifestPath, manifest } = await loadManifest(root);

  const { rulesPath, rulesSource } = await loadProjectRules(root, manifest);
  const siteDir = await loadProjectSiteDir(root, manifest);
  const { apis, apisDir } = await loadProjectApis(root, manifest);
  const bindings = await loadProjectBindings(root, manifest);
  const seedPath = await loadProjectSeedPath(root, manifest);

  return {
    dir: root,
    manifestPath,
    manifest,
    rulesPath,
    rulesSource,
    siteDir,
    apis,
    apisDir,
    bindings,
    seedPath,
  };
}

/** Read and validate a project's seed JSON/JSONC file. */
export async function loadSeedDocuments(seedPath: string): Promise<ProjectSeedDocument[]> {
  const docs = parseSeedFile(await readFile(seedPath, "utf8"), basename(seedPath));
  const encoder = new TextEncoder();
  for (const doc of docs) {
    const path = doc.id === undefined ? doc.collection : `${doc.collection}/${doc.id}`;
    try {
      parseCollectionPath(doc.collection);
      if (doc.id !== undefined) parseDocumentPath(path);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new FlamingoError("INVALID_QUERY", `Invalid seed record '${path}' in '${basename(seedPath)}': ${msg}`);
    }
    const bytes = encoder.encode(JSON.stringify(doc.data)).byteLength;
    if (bytes > MAX_DOCUMENT_BYTES) {
      throw new FlamingoError("DOCUMENT_TOO_LARGE", `Seed record '${path}' exceeds the 1 MiB limit.`);
    }
  }
  return docs;
}
