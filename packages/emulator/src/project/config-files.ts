import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, extname, join, relative, resolve, sep } from "node:path";
import { DEFAULT_APIS_DIR, DEFAULT_BINDINGS_DIR, DEFAULT_RULES_FILENAME, parseJsonc } from "@flamingo/protocol";
import { readManifestObject } from "./manifest.ts";

function safeRelativePosix(root: string, abs: string): string | null {
  const resolvedRoot = resolve(root);
  const resolvedAbs = resolve(abs);
  if (resolvedAbs !== resolvedRoot && !resolvedAbs.startsWith(`${resolvedRoot}${sep}`)) return null;
  const rel = relative(resolvedRoot, resolvedAbs).split(sep).join("/");
  if (!rel || rel.startsWith("..")) return null;
  return rel;
}

/**
 * Collect declarative config files (`flamingo.jsonc`, `flamingo.rules`, `apis/*.jsonc`) from
 * `projectDir` for in-process activation via `DatabaseDO.commitSiteFiles`.
 *
 * The emulator cannot run code, so stored bindings (`bindings/*.ts`) and the schedules and triggers
 * that call them, and APIs' webhooks, are left out, and named in `skipped`.
 */
export async function collectLocalConfigFiles(projectDir: string): Promise<{
  files: Map<string, string>;
  rulesFilename: string;
  apisDir: string;
  skipped: string[];
}> {
  const root = resolve(projectDir);
  const files = new Map<string, string>();
  const skipped = await listBindingFiles(root);
  const manifestInfo = await readManifestObject(root);
  let rulesRel = DEFAULT_RULES_FILENAME;
  let apisDirRel = DEFAULT_APIS_DIR;

  if (manifestInfo) {
    const obj = { ...manifestInfo.obj };
    if (typeof obj.rules === "string" && obj.rules.trim()) {
      rulesRel = obj.rules.trim().replaceAll("\\", "/").replace(/^\.\//, "");
    }
    if (typeof obj.apis === "string" && obj.apis.trim()) {
      apisDirRel = obj.apis.trim().replaceAll("\\", "/").replace(/^\.\//, "");
    }
    const callers = ["schedules", "triggers"].filter((key) => key in obj);
    const webhooks: string[] = [];
    if (obj.apis && typeof obj.apis === "object" && !Array.isArray(obj.apis)) {
      obj.apis = Object.fromEntries(
        Object.entries(obj.apis).map(([id, api]) => {
          const { text, hadWebhook } = withoutWebhook(JSON.stringify(api), id);
          if (hadWebhook) webhooks.push(`apis.${id}.webhook`);
          return [id, JSON.parse(text)];
        }),
      );
    }
    if ("bindings" in obj || callers.length > 0 || webhooks.length > 0) {
      skipped.push(...[...callers, ...webhooks].map((key) => `${manifestInfo.filename} ${key}`));
      for (const key of ["bindings", ...callers]) delete obj[key];
      files.set("flamingo.jsonc", JSON.stringify(obj, null, 2));
    } else {
      files.set(manifestInfo.filename, manifestInfo.rawText);
    }
  }

  const rulesAbs = resolve(root, rulesRel);
  const safeRulesRel = safeRelativePosix(root, rulesAbs);
  if (safeRulesRel && existsSync(rulesAbs)) {
    if ((await stat(rulesAbs)).isFile()) files.set(safeRulesRel, await readFile(rulesAbs, "utf8"));
  }

  const apisDirAbs = resolve(root, apisDirRel);
  const safeApisDirRel = safeRelativePosix(root, apisDirAbs);
  if (safeApisDirRel && existsSync(apisDirAbs)) {
    try {
      const entries = await readdir(apisDirAbs, { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (!entry.isFile() || entry.name.startsWith(".")) continue;
        const ext = extname(entry.name).toLowerCase();
        if (ext !== ".jsonc" && ext !== ".json") continue;
        const abs = join(apisDirAbs, entry.name);
        const path = `${safeApisDirRel}/${entry.name}`;
        const { text, hadWebhook } = withoutWebhook(await readFile(abs, "utf8"), entry.name);
        if (hadWebhook) skipped.push(`${path} webhook`);
        files.set(path, text);
      }
    } catch {
      // Directory unreadable or vanished between checks.
    }
  }

  return {
    files,
    rulesFilename: basename(rulesRel),
    apisDir: apisDirAbs,
    skipped,
  };
}

/** An API manifest without the webhook that would call a binding; unreadable ones as they are, to be reported when deployed. */
function withoutWebhook(text: string, filename: string): { text: string; hadWebhook: boolean } {
  let parsed: unknown;
  try {
    parsed = parseJsonc(text, filename);
  } catch {
    return { text, hadWebhook: false };
  }
  if (!parsed || typeof parsed !== "object" || !("webhook" in parsed)) return { text, hadWebhook: false };
  const { webhook: _, ...rest } = parsed;
  return { text: JSON.stringify(rest, null, 2), hadWebhook: true };
}

/** The project's stored bindings, as paths relative to it. */
async function listBindingFiles(root: string): Promise<string[]> {
  const names = await readdir(resolve(root, DEFAULT_BINDINGS_DIR)).catch(() => []);
  return names
    .filter((name) => extname(name) === ".ts" && !name.startsWith("."))
    .sort()
    .map((name) => `${DEFAULT_BINDINGS_DIR}/${name}`);
}
