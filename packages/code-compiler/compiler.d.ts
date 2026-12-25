import type { CompiledSite, SiteSource } from "@flamingo/protocol";
import type { CompileResult } from "./index.ts";

/** The compiler, which no source can spoil for the next. `loadModule` answers the compiled `compiler.wasm`. */
export function createCompiler(loadModule: () => WebAssembly.Module): {
  compile(source: string, declarations: boolean): CompileResult;
  compileSite(files: SiteSource[], allPaths: string[]): CompiledSite;
};
