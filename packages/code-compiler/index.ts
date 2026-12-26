/// <reference path="./wasm-module.d.ts" />
import ISOLATE_SOURCE from "./isolate.js?raw";
import COMPILER_SOURCE from "./compiler.js?raw";
import GLUE_SOURCE from "./wasm/compiler-glue.js?raw";
import INPUTS_HASH from "./wasm/inputs.sha256?raw";

/**
 * Flamingo's code compiler, for a compiler isolate of its own: oxc (`src/lib.rs`, built to
 * `wasm/compiler.wasm` by `build.ts`, which a bundle's build runs through `./vite.ts`) turns
 * TypeScript into JavaScript, erasing types without checking them, and extracts a module's
 * declarations, as with `isolatedDeclarations`. Its entrypoint is `isolate.js`
 * ({@link CompilerEntrypoint}); a runtime loads these modules into an isolate. Sites' apps are no
 * matter of its: `@flamingo/site-build` builds those, before they are pushed.
 */

/** What compiling a module gives (the entrypoint's `compile(source, { declarations })`). */
export type CompileResult =
  | { ok: true; js: string; declarations?: string; warnings?: string[] }
  | { ok: false; errors: string[] };

/** What the compiler isolate's entrypoint (`isolate.js`) answers, over Workers RPC. */
export interface CompilerEntrypoint {
  compile(source: string, options?: { declarations?: boolean }): Promise<CompileResult>;
}

/** Which build of the compiler this is: part of any key an isolate of it is cached by. */
export const COMPILER_VERSION: string = INPUTS_HASH.trim().slice(0, 16);

/** The compiler isolate's modules, by name, and its main module. */
export interface CompilerModules {
  mainModule: string;
  modules: Record<string, string | { wasm: WebAssembly.Module }>;
}

/** The compiler isolate's modules. The wasm (3.3 MB) loads only when this is first called. */
export async function compilerModules(): Promise<CompilerModules> {
  const { default: wasm } = await import("./wasm/compiler.wasm?module");
  return {
    mainModule: "isolate.js",
    modules: {
      "isolate.js": ISOLATE_SOURCE,
      "compiler.js": COMPILER_SOURCE,
      "wasm/compiler-glue.js": GLUE_SOURCE,
      "compiler.wasm": { wasm },
    },
  };
}
