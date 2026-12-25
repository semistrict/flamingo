import { access, readdir, readFile, stat } from "node:fs/promises";
import { basename, extname, join, relative, resolve, sep } from "node:path";
import {
  DEFAULT_APIS_DIR,
  DEFAULT_RULES_FILENAME,
  DEFAULT_SEED_FILENAMES,
  DEFAULT_SITE_DIR,
  FlamingoError,
  MAX_DOCUMENT_BYTES,
  parseBindingDefinition,
  parseCollectionPath,
  parseDocumentPath,
  parseJsonc,
  PROJECT_MANIFEST_FILENAME,
  PROJECT_MANIFEST_FILENAMES,
  ProjectApiSpecSchema,
  ProjectSeedFileSchema,
  SiteProjectManifestSchema,
  type BindingDefinition,
  type ProjectApiSpec,
  type ProjectSeedDocument,
  type SiteProjectManifest,
} from "@flamingo/protocol";
import type { LoadedProject } from "./types.ts";

export async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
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
  const candidate = join(root, DEFAULT_SITE_DIR);
  if (await isDirectory(candidate)) return candidate;
  if (manifest.site) {
    throw new FlamingoError(
      "NOT_FOUND",
      `Manifest configures 'site' but directory '${DEFAULT_SITE_DIR}/' does not exist. Set site.dir or create '${DEFAULT_SITE_DIR}/'.`,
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
  for (const [name, spec] of Object.entries(manifest.bindings ?? {})) {
    const abs = resolveProjectPath(root, spec.source, `bindings.${name}.source`);
    if (!(await fileExists(abs))) {
      throw new FlamingoError("NOT_FOUND", `Binding '${name}' source file '${spec.source}' not found at '${abs}'.`);
    }
    bindings[name] = parseBindingDefinition(name, { description: spec.description, source: await readFile(abs, "utf8") });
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
  let raw: unknown;
  try {
    raw = parseJsonc(await readFile(seedPath, "utf8"), basename(seedPath));
  } catch (err) {
    throw new FlamingoError("INVALID_QUERY", err instanceof Error ? err.message : String(err));
  }
  const parsed = ProjectSeedFileSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
    throw new FlamingoError("INVALID_QUERY", `Invalid seed file '${basename(seedPath)}': ${issues}`);
  }
  const docs = Array.isArray(parsed.data) ? parsed.data : parsed.data.documents;
  const encoder = new TextEncoder();
  for (let i = 0; i < docs.length; i++) {
    const doc = docs[i]!;
    try {
      parseCollectionPath(doc.collection);
      if (doc.id !== undefined) {
        parseDocumentPath(`${doc.collection}/${doc.id}`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new FlamingoError(
        "INVALID_QUERY",
        `Invalid seed document #${i + 1} in '${basename(seedPath)}': ${msg}`,
      );
    }
    const bytes = encoder.encode(JSON.stringify(doc.data)).byteLength;
    if (bytes > MAX_DOCUMENT_BYTES) {
      throw new FlamingoError(
        "DOCUMENT_TOO_LARGE",
        `Seed document #${i + 1} (${doc.collection}${doc.id ? `/${doc.id}` : ""}) exceeds 1 MiB limit.`,
      );
    }
  }
  return docs;
}
