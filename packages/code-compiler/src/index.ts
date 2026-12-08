import TYPESCRIPT_PACKAGE from "typescript/package.json";
import COMPILER_SOURCE from "./compiler.js?raw";

/**
 * The compiler isolate: TypeScript (`typescript.js`, a CommonJS module) and the entrypoint that
 * drives it (`compiler.js`, see there). A runtime loads these modules into an isolate of its own.
 */

/** The TypeScript version the compiler runs: part of any key an isolate of it is cached by. */
export const TYPESCRIPT_VERSION: string = TYPESCRIPT_PACKAGE.version;

/** The compiler isolate's modules, by name, and its main module. */
export interface CompilerModules {
  mainModule: string;
  modules: Record<string, string | { cjs: string }>;
}

/** The compiler isolate's modules. TypeScript's own source (9 MB) loads only when this is first called. */
export async function compilerModules(): Promise<CompilerModules> {
  const { default: typescript } = await import("typescript/lib/typescript.js?raw");
  return { mainModule: "compiler.js", modules: { "compiler.js": COMPILER_SOURCE, "typescript.js": { cjs: typescript } } };
}
