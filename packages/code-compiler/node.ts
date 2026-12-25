import { readFileSync } from "node:fs";
import type { CompiledSite, SiteSource } from "@flamingo/protocol";
import { compileSite, initSync } from "./wasm/compiler-glue.js";

/**
 * Flamingo's compiler of sites' modules in this process, for Node.js (`flamingo dev`,
 * `flamingo deploy`): the same wasm as the server's compiler isolate runs (`./index.ts`), and a
 * `SiteCompiler` for `buildSiteApp` (`@flamingo/core`). The wasm (1.3 MB) loads at the first call.
 *
 * `wasm` is where it is: a bundle that carries its own copy of `compiler.wasm` says where.
 */
export function nodeSiteCompiler(wasm: string | URL = new URL("./wasm/compiler.wasm", import.meta.url)): {
  compileSite(files: SiteSource[], allPaths: string[]): CompiledSite;
} {
  let loaded = false;
  return {
    compileSite(files, allPaths) {
      if (!loaded) {
        initSync({ module: readFileSync(wasm) });
        loaded = true;
      }
      return compileSite(files, allPaths) as CompiledSite;
    },
  };
}
