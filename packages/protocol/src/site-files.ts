import { PROJECT_MANIFEST_FILENAMES } from "./project.ts";

/**
 * Which files of a site directory are left out of the site, wherever it is served from: a build the
 * CLI uploads, a project `flamingo dev` runs, or the site's own Git branch.
 */

const ALWAYS_IGNORED = new Set(["node_modules", "thumbs.db", ".ds_store"]);

/** What is at the top of a project and not part of its site, for a site directory that is the project's own. */
const PROJECT_FILES = new Set([
  ...PROJECT_MANIFEST_FILENAMES,
  "flamingo.rules",
  "package.json",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "tsconfig.json",
  "bindings",
  "apis",
]);

function isIgnoredEntry(name: string, path: string, ignore: readonly string[]): boolean {
  if (name.startsWith(".") || ALWAYS_IGNORED.has(name.toLowerCase())) return true;
  return ignore.some(
    (pattern) =>
      pattern !== "" &&
      (name === pattern ||
        path === pattern ||
        path.startsWith(`${pattern}/`) ||
        (pattern.startsWith("*.") && name.endsWith(pattern.slice(1)))),
  );
}

/**
 * Whether a file or directory is left out: it, or a directory it is in, is a dotfile,
 * `node_modules` or an operating system's leftover, or matches one of `ignore` (`site.ignore` in
 * `flamingo.jsonc`: a name, a path within the site directory, or `*.ext`).
 * `path` is relative to the site directory, with forward slashes. `isProjectDir`: the site directory
 * is the project's own (`site.dir` is `.`), so that its configuration is left out too.
 */
export function isIgnoredSiteFile(
  path: string,
  ignore: readonly string[],
  { isProjectDir = false }: { isProjectDir?: boolean } = {},
): boolean {
  const parts = path.split("/").filter(Boolean);
  if (isProjectDir && PROJECT_FILES.has(parts[0] ?? "")) return true;
  return parts.some((name, i) => isIgnoredEntry(name, parts.slice(0, i + 1).join("/"), ignore));
}
