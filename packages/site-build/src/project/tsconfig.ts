import { applyEdits, format, modify } from "jsonc-parser";
import { parseJsonc } from "@flamingo/protocol";
import { setJsoncValue } from "./edit-jsonc.ts";

/** What the `tsconfig.json` of a project without packages extends: Flamingo keeps the types beside its files, for editors. */
export const EDITOR_TSCONFIG = "./.flamingo/tsconfig.json";

/** As sites are built: each module by itself, and types only to be checked. */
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

/** Server code. The types that pages import from there are checked with the pages. */
export const NOT_FOR_PAGES = ["bindings"];

const PROJECT_OPTIONS = {
  ...COMPILER_OPTIONS,
  types: ["vite/client", "flamingo/types"],
  paths: { "@/*": ["./*"] },
};

interface Tsconfig {
  extends?: unknown;
  compilerOptions?: Record<string, unknown>;
  include?: unknown;
  files?: unknown;
}

/** What is checked: the site, by what it starts at, with all it imports. Scripts and tests beside it are not. */
export interface CheckedFiles {
  /** Files and directories, from the project's. */
  site: readonly string[];
  outDir: string;
}

/** The `tsconfig.json` of a project that has none. */
export function newTsconfig(files: CheckedFiles): string {
  return withSettings("{}", files);
}

/**
 * A `tsconfig.json` that extended the one Flamingo keeps in `.flamingo/`, made to stand by itself: the
 * types now come from the project's packages. What the author set in it stays. Null when it extends
 * something else, and so needs nothing.
 */
export function standaloneTsconfig(text: string, files: CheckedFiles): string | null {
  if (parseJsonc<Tsconfig>(text).extends !== EDITOR_TSCONFIG) return null;
  return withSettings(applyEdits(text, modify(text, ["extends"], undefined, {})), files);
}

/** `text` with the settings that it does not have. */
function withSettings(text: string, { site, outDir }: CheckedFiles): string {
  const own = parseJsonc<Tsconfig>(text);
  let edited = text;
  for (const [name, value] of Object.entries(PROJECT_OPTIONS)) {
    if (own.compilerOptions?.[name] === undefined) edited = setJsoncValue(edited, ["compilerOptions", name], value);
  }
  if (!own.include && !own.files) {
    edited = setJsoncValue(edited, ["include"], [...site, "**/*.d.ts"]);
    edited = setJsoncValue(edited, ["exclude"], ["node_modules", outDir, ...NOT_FOR_PAGES]);
  }
  return `${applyEdits(edited, format(edited, undefined, { insertSpaces: true, tabSize: 2 })).trimEnd()}\n`;
}
