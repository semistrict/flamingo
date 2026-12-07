import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  FlamingoError,
  OrgThemeInputSchema,
  parseJsonc,
  type OrgThemeInput,
  type ResolvedOrgTheme,
} from "@flamingo/protocol";

export interface LoadedOrgThemeDir {
  theme: OrgThemeInput;
  files: string[];
}

async function readIfExists(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw err;
  }
}

/**
 * Load an organization theme from a directory (`theme.jsonc` / `theme.json`, optional `theme.css`,
 * optional `guidelines.md`) or directly from a single `.json` / `.jsonc` file.
 */
export async function loadOrgThemeDir(targetPath: string): Promise<LoadedOrgThemeDir> {
  const abs = resolve(targetPath);
  let info;
  try {
    info = await stat(abs);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      throw new FlamingoError("NOT_FOUND", `Theme path '${targetPath}' does not exist.`, {
        hint: "Pass a directory containing theme.jsonc (or theme.json), optional theme.css, and optional guidelines.md.",
      });
    }
    throw err;
  }

  let rawConfig: Record<string, unknown> = {};
  const files: string[] = [];

  if (info.isFile()) {
    const raw = await readFile(abs, "utf8");
    const parsed = parseJsonc(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new FlamingoError("INVALID_QUERY", `Theme file '${targetPath}' must contain a JSON/JSONC object.`);
    }
    rawConfig = { ...(parsed as Record<string, unknown>) };
    files.push(abs);
  } else if (info.isDirectory()) {
    const jsoncPath = join(abs, "theme.jsonc");
    const jsonPath = join(abs, "theme.json");
    const cssPath = join(abs, "theme.css");
    const guidelinesPath = join(abs, "guidelines.md");

    const jsoncText = await readIfExists(jsoncPath);
    const jsonText = jsoncText === null ? await readIfExists(jsonPath) : null;
    const configPath = jsoncText !== null ? jsoncPath : jsonText !== null ? jsonPath : null;
    const configText = jsoncText ?? jsonText;
    if (configText !== null && configPath !== null) {
      const parsed = parseJsonc(configText);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new FlamingoError("INVALID_QUERY", `Theme config '${configPath}' must contain a JSON/JSONC object.`);
      }
      rawConfig = { ...(parsed as Record<string, unknown>) };
      files.push(configPath);
    }

    const cssText = await readIfExists(cssPath);
    if (cssText !== null) {
      if (rawConfig.customCss !== undefined) {
        throw new FlamingoError(
          "INVALID_QUERY",
          "Theme specifies both 'theme.css' and 'customCss' in theme.jsonc/theme.json.",
          { hint: "Keep CSS in theme.css and remove 'customCss' from theme.jsonc/theme.json." },
        );
      }
      if (cssText.trim().length > 0) rawConfig.customCss = cssText;
      files.push(cssPath);
    }

    const guidelinesText = await readIfExists(guidelinesPath);
    if (guidelinesText !== null) {
      if (rawConfig.guidelines !== undefined) {
        throw new FlamingoError(
          "INVALID_QUERY",
          "Theme specifies both 'guidelines.md' and 'guidelines' in theme.jsonc/theme.json.",
          { hint: "Keep guidelines in guidelines.md and remove 'guidelines' from theme.jsonc/theme.json." },
        );
      }
      if (guidelinesText.trim().length > 0) rawConfig.guidelines = guidelinesText.trim();
      files.push(guidelinesPath);
    }

    if (files.length === 0) {
      throw new FlamingoError(
        "INVALID_QUERY",
        `No theme files found in '${targetPath}'.`,
        {
          hint: "Add theme.jsonc (or theme.json), optional theme.css, and/or guidelines.md to this directory.",
        },
      );
    }
  } else {
    throw new FlamingoError("INVALID_QUERY", `'${targetPath}' must be a directory or JSON/JSONC file.`);
  }

  const parsed = OrgThemeInputSchema.safeParse(rawConfig);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
    throw new FlamingoError("INVALID_QUERY", `Invalid org theme: ${where}${issue?.message ?? parsed.error.message}`, {
      details: { issues: parsed.error.issues },
      hint: "Check OrgThemeInput fields (appearance, colors, darkColors, lightColors, fonts, radius, stylesheets, customCss, guidelines).",
    });
  }

  return { theme: parsed.data, files };
}

/** Write the active organization theme to a local directory (`theme.json`, optional `theme.css`, `guidelines.md`). */
export async function writeOrgThemeDir(dir: string, resolved: ResolvedOrgTheme): Promise<{ dir: string; files: string[] }> {
  const absDir = resolve(dir);
  await mkdir(absDir, { recursive: true });
  const files: string[] = [];

  const config: Record<string, unknown> = resolved.config
    ? { ...resolved.config }
    : { appearance: resolved.appearance };
  const customCss = typeof config.customCss === "string" ? config.customCss : undefined;
  const guidelines = typeof config.guidelines === "string" ? config.guidelines : undefined;
  delete config.customCss;
  delete config.guidelines;

  const jsonPath = join(absDir, "theme.json");
  await writeFile(jsonPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  files.push(jsonPath);

  if (customCss && customCss.trim().length > 0) {
    const cssPath = join(absDir, "theme.css");
    await writeFile(cssPath, customCss.endsWith("\n") ? customCss : `${customCss}\n`, "utf8");
    files.push(cssPath);
  }
  if (guidelines && guidelines.trim().length > 0) {
    const guidePath = join(absDir, "guidelines.md");
    await writeFile(guidePath, guidelines.endsWith("\n") ? guidelines : `${guidelines}\n`, "utf8");
    files.push(guidePath);
  }

  return { dir: absDir, files };
}
