/**
 * Paths within a site (`tasks.jsx`), and as people know them: from the project's root, the site's
 * directory first (`pages/tasks.jsx`).
 */

/** `site.dir` without `./` and slashes around it; empty when the site is the project's root. */
export function normalizeSiteDir(dir: string): string {
  return joinPath("", dir) ?? "";
}

export function projectPath(dir: string, path: string): string {
  return dir ? `${dir}/${path}` : path;
}

/** Where `relative` leads from the directory `from`, or null when that is above the root. */
export function joinPath(from: string, relative: string): string | null {
  const parts = from.split("/").filter(Boolean);
  for (const part of relative.split("/")) {
    if (part === "..") {
      if (parts.pop() === undefined) return null;
    } else if (part && part !== ".") {
      parts.push(part);
    }
  }
  return parts.join("/");
}

export function directoryOf(path: string): string {
  return path.slice(0, Math.max(path.lastIndexOf("/"), 0));
}

/** What an import from the project's root starts with, wherever it is written. */
const FROM_ROOT = "@/";

/** Whether an import names a file of the project: by its path from the importing file, or from the root. */
export function isImportOfProject(specifier: string): boolean {
  return specifier.startsWith(FROM_ROOT) || /^\.\.?(?:\/|$)/.test(specifier);
}

/** Where such an import in the file at `importer` leads, as it is written; null when that is outside the project. */
export function targetOf(specifier: string, importer: string): string | null {
  const [path] = specifier.split("?") as [string];
  return path.startsWith(FROM_ROOT) ? joinPath("", path.slice(FROM_ROOT.length)) : joinPath(directoryOf(importer), path);
}

/** How the file at `importer` is to import the file at `target`: by its name from beside or above it, or else from the root. */
export function specifierOf(target: string, importer: string): string {
  const here = directoryOf(importer);
  if (here === "") return `./${target}`;
  return target.startsWith(`${here}/`) ? `./${target.slice(here.length + 1)}` : FROM_ROOT + target;
}

/** `path` without its extension. */
export function stemOf(path: string): string {
  return path.replace(/\.[^./]+$/, "");
}

/** Files that are JavaScript once they are built. Declarations (`.d.ts`) hold none. */
export function isCompiled(path: string): boolean {
  return /\.(?:jsx|tsx|ts|mdx)$/.test(path) && !path.endsWith(".d.ts");
}

/** Files a browser loads as modules: compiled ones, and JavaScript served as it is written. */
export function isModule(path: string): boolean {
  return isCompiled(path) || /\.m?js$/.test(path);
}

/** Files a module imports as their address. */
export const ASSET_EXTENSIONS: readonly string[] = (
  "apng avif bmp cur gif ico jfif jpeg jpg jxl pjp pjpeg png svg webp " +
  "aac flac m4a mov mp3 mp4 ogg opus vtt wav webm eot otf ttf woff woff2 pdf txt webmanifest glb"
).split(" ");

export function isAsset(path: string): boolean {
  return ASSET_EXTENSIONS.includes(path.slice(path.lastIndexOf(".") + 1).toLowerCase());
}
