import { mkdir, readdir, readFile, rm, rmdir, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { reactRuntimeDir } from "@flamingo/emulator";
import { findSiteAppEntry } from "@flamingo/core";
import { DEFAULT_SITE_DIR, isIgnoredSiteFile, type SiteProjectManifest } from "@flamingo/protocol";
import { fileExists } from "./load.ts";

/** Where a project has the types of built-in React: beside its files, and never in Git. */
export const EDITOR_DIR = ".flamingo";

/** What a TypeScript project's own `tsconfig.json` extends. */
export const EDITOR_TSCONFIG = `./${EDITOR_DIR}/tsconfig.json`;

/** Files a module imports as their URL (`ASSETS` in the compiler's `imports.rs`). */
export const ASSET_EXTENSIONS = (
  "apng avif bmp cur gif ico jfif jpeg jpg jxl pjp pjpeg png svg webp " +
  "aac flac m4a mov mp3 mp4 ogg opus vtt wav webm eot otf ttf woff woff2 pdf txt webmanifest glb"
).split(" ");

/** The packages a site can import, and the files that declare them. */
const PACKAGE_TYPES = {
  "flamingo/react": "flamingo-react.d.ts",
  "flamingo/router": "flamingo-router.d.ts",
  "flamingo/charts": "flamingo-charts.d.ts",
  "flamingo/table": "flamingo-table.d.ts",
  "flamingo/csv": "flamingo-csv.d.ts",
  "flamingo/command": "flamingo-command.d.ts",
  "flamingo/combobox": "flamingo-combobox.d.ts",
  "flamingo/calendar": "flamingo-calendar.d.ts",
  "flamingo/editor": "flamingo-editor.d.ts",
  "flamingo/sortable": "flamingo-sortable.d.ts",
  "flamingo/3d": "flamingo-3d.d.ts",
  "flamingo/mdx": "flamingo-mdx.d.ts",
  "flamingo/icons/*": "flamingo-icon.d.ts",
  react: "react/index.d.ts",
  "react/jsx-runtime": "react/jsx-runtime.d.ts",
  "react-dom": "react-dom/index.d.ts",
  // Not for sites: what React's own types import.
  csstype: "csstype/index.d.ts",
};

/**
 * Give the editor what it needs to know React and `flamingo/react` in a project written in them,
 * without `node_modules`: `.flamingo/`, which Git ignores, and for TypeScript a `tsconfig.json` of
 * the project's own, unless it has one. Returns the files to commit that it made.
 */
export async function writeEditorTypes(projectDir: string, manifest: SiteProjectManifest | undefined): Promise<string[]> {
  if (manifest?.site?.build) return [];
  const root = resolve(projectDir);
  const siteDir = resolve(root, manifest?.site?.dir ?? DEFAULT_SITE_DIR);
  if (findSiteAppEntry(await readdir(siteDir).catch(() => [])) === null) return [];

  const editorDir = join(root, EDITOR_DIR);
  const types = join(reactRuntimeDir(), "types");
  const include = relative(editorDir, siteDir).split(sep).join("/");
  await writeChanged(join(editorDir, ".gitignore"), "*\n");
  await writeChanged(join(editorDir, "tsconfig.json"), `${JSON.stringify(tsconfig(include), null, 2)}\n`);
  await writeChanged(join(editorDir, "types", "files.d.ts"), FILE_TYPES);
  for (const entry of await readdir(types, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = join(entry.parentPath, entry.name);
    await writeChanged(join(editorDir, "types", relative(types, file)), await readFile(file, "utf8"));
  }

  const own = join(root, "tsconfig.json");
  if ((await fileExists(own)) || !(await hasTypeScript(root, siteDir, manifest?.site?.ignore))) return [];
  await writeFile(own, `{ "extends": "${EDITOR_TSCONFIG}" }\n`);
  return ["tsconfig.json"];
}

/**
 * Take back `.flamingo/` from a project that has the types in its own packages. Whatever else is in
 * the directory stays.
 */
export async function removeEditorTypes(projectDir: string): Promise<void> {
  const editorDir = join(resolve(projectDir), EDITOR_DIR);
  for (const name of [".gitignore", "tsconfig.json", "types"]) await rm(join(editorDir, name), { recursive: true, force: true });
  await rmdir(editorDir).catch(() => {});
}

/** Compiles as the server does: each module by itself, imports named by their files. */
export const COMPILER_OPTIONS = {
  target: "es2023",
  lib: ["es2023", "dom", "dom.iterable"],
  module: "esnext",
  moduleResolution: "bundler",
  jsx: "react-jsx",
  strict: true,
  noEmit: true,
  allowJs: true,
  allowImportingTsExtensions: true,
  isolatedModules: true,
  skipLibCheck: true,
};

function tsconfig(site: string) {
  return {
    compilerOptions: {
      ...COMPILER_OPTIONS,
      types: [],
      paths: Object.fromEntries(Object.entries(PACKAGE_TYPES).map(([name, file]) => [name, [`./types/${file}`]])),
    },
    include: [site, "./types/files.d.ts"],
  };
}

const FILE_TYPES = [
  'declare module "*.css" {}',
  'declare module "*.mdx" { const Document: import("react").ComponentType<{ components?: import("flamingo/mdx").MdxComponents }>; export default Document; }',
  ...ASSET_EXTENSIONS.map((extension) => `declare module "*.${extension}" { const url: string; export default url; }`),
  "",
].join("\n");

async function hasTypeScript(projectDir: string, siteDir: string, ignore: readonly string[] = []): Promise<boolean> {
  const isProjectDir = projectDir === siteDir;
  const paths = (await readdir(siteDir, { recursive: true })).map((path) => path.split(sep).join("/"));
  return paths.some((path) => /\.tsx?$/.test(path) && !isIgnoredSiteFile(path, ignore, { isProjectDir }));
}

/** An editor reads a file again whenever it is written, and most times there is nothing new in it. */
async function writeChanged(path: string, text: string): Promise<void> {
  if ((await readFile(path, "utf8").catch(() => null)) === text) return;
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
}
