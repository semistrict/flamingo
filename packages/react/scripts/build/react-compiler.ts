import { readFile } from "node:fs/promises";
import { transform } from "oxc-transform-react";

/**
 * A module of the kit with its components and hooks compiled by React Compiler, as sites' own are: they
 * remember what they made until what it was made from changes, and nobody writes `useMemo` for that.
 * What React Compiler cannot compile is an error, because nobody would notice that it remembers nothing.
 * A component that must run each time says so with `"use no memo"`.
 */
export async function compileReact(path: string, source?: string): Promise<string> {
  const { code, errors } = await transform(path, source ?? (await readFile(path, "utf8")), {
    jsx: "preserve",
    reactCompiler: { panicThreshold: "all_errors" },
  });
  if (errors.length > 0) throw new Error(errors.map(({ message, codeframe }) => `${path}: ${message}\n${codeframe ?? ""}`).join("\n"));
  return code;
}
