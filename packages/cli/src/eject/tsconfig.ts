import { applyEdits, format, modify } from "jsonc-parser";
import { parseJsonc } from "@flamingo/protocol";
import { setJsoncValue } from "../project/edit-jsonc.ts";
import { COMPILER_OPTIONS, EDITOR_TSCONFIG } from "../project/editor-types.ts";

/**
 * A `tsconfig.json` that extended the one Flamingo keeps in `.flamingo/`, made to stand by itself: the
 * types now come from the project's packages. What the author set in it stays. Null when it extends
 * something else, and so needs nothing.
 */
export function standaloneTsconfig(text: string, siteDir: string): string | null {
  const own = parseJsonc<{ extends?: unknown; compilerOptions?: Record<string, unknown>; include?: unknown; files?: unknown }>(text);
  if (own.extends !== EDITOR_TSCONFIG) return null;

  let edited = applyEdits(text, modify(text, ["extends"], undefined, {}));
  for (const [name, value] of Object.entries({ ...COMPILER_OPTIONS, types: ["vite/client"] })) {
    if (own.compilerOptions?.[name] === undefined) edited = setJsoncValue(edited, ["compilerOptions", name], value);
  }
  if (!own.include && !own.files) edited = setJsoncValue(edited, ["include"], [siteDir]);
  return applyEdits(edited, format(edited, undefined, { insertSpaces: true, tabSize: 2 }));
}
