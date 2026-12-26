import { readFile } from "node:fs/promises";
import { relative, sep } from "node:path";
import { projectPath } from "@flamingo/core";
import type { SiteError } from "@flamingo/protocol";

/** What Rolldown and Vite's plugins say of one thing that is wrong. */
interface BuildError {
  message?: string;
  code?: string;
  /** The module it is in, and for a missing export, the one that lacks it. */
  id?: string;
  exporter?: string;
  loc?: { file?: string; line?: number; column?: number };
  /** Where MDX has it. */
  place?: { line?: number; column?: number };
  hint?: string;
}

interface Site {
  /** The directory of the site, and what the project calls it. */
  site: string;
  dir: string;
}

/** What went wrong in a build, by the site's files. Anything that has to do with none of them is thrown. */
export async function siteErrors(err: unknown, site: Site): Promise<SiteError[]> {
  const all = (err as { errors?: BuildError[] }).errors ?? [err as BuildError];
  const errors = (await Promise.all(all.map((error) => siteError(error, site)))).filter((error) => error !== null);
  if (errors.length === 0) throw err;
  return errors;
}

async function siteError(error: BuildError, { site, dir }: Site): Promise<SiteError | null> {
  const inProject = (file: string) => projectPath(dir, relative(site, file).split(sep).join("/"));
  const isInSite = (file: string | undefined): file is string => file?.startsWith(site + sep) ?? false;

  const file = (error.loc?.file ?? error.id)?.split("?")[0];
  if (!isInSite(file)) {
    // Only the module that the page loads imports a file of the site from outside of it.
    if (error.code !== "MISSING_EXPORT" || !isInSite(error.exporter)) return null;
    const path = inProject(error.exporter);
    return {
      path,
      message: `${path} has no default export, and that is the component Flamingo renders.`,
      hint: "Write 'export default' before the app's component.",
    };
  }
  const message = firstLine(error.message ?? String(error), site, dir);
  // Rolldown has this one's place in the compiled module.
  const missing = error.code === "MISSING_EXPORT" ? /"(.+?)"/.exec(message)?.[1] : undefined;
  const place = missing ? await placeOf(file, new RegExp(`(?<![\\w$])${escapeRegExp(missing)}(?![\\w$])`)) : placeIn(error, file);
  return { path: inProject(file), ...place, message, ...(error.hint ? { hint: error.hint } : {}) };
}

/** Lines and columns from 1. */
function placeIn({ loc, place, message = "" }: BuildError, file: string): Pick<SiteError, "line" | "column"> {
  if (loc?.line) return { line: loc.line, column: (loc.column || 0) + 1 };
  if (place?.line) return { line: place.line, column: place.column ?? 1 };
  const [, line, column] = new RegExp(`${escapeRegExp(file)}:(\\d+):(\\d+)`).exec(message) ?? [];
  return line ? { line: Number(line), column: Number(column) } : {};
}

/** What an error says, without colors, the name of its plugin and the frame of source that follows. */
function firstLine(message: string, site: string, dir: string): string {
  // Rolldown names files from where it runs, however many steps up that takes.
  const paths = new RegExp(`(?:(?:\\.\\./)*|/)${escapeRegExp(site.slice(1))}/`, "g");
  const lines = message
    .replace(/\u001b\[[0-9;]*m/g, "")
    .replace(paths, dir ? `${dir}/` : "")
    .replaceAll(`"${relative(process.cwd(), site)}/`, `"${dir ? `${dir}/` : ""}`)
    .split("\n")
    .map((line) => line.replace(/^\[[^\]]+\]\s*/, "").trim());
  return lines.find(Boolean) ?? message;
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Where `file` first has `text`; null when it is not written that way. */
async function placeOf(file: string, text: RegExp): Promise<{ line: number; column: number } | null> {
  const source = await readFile(file, "utf8");
  const at = source.search(text);
  if (at === -1) return null;
  const before = source.slice(0, at).split("\n");
  return { line: before.length, column: before.at(-1)!.length + 1 };
}

export const placeOfImport = (file: string, specifier: string) => placeOf(file, new RegExp(`(["'])${escapeRegExp(specifier)}\\1`));
