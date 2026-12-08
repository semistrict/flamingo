import { buildCompiler } from "./build.ts";

/**
 * A Vite plugin for a build that bundles the compiler (`index.ts` imports `wasm/`): it builds the
 * wasm first when its sources changed since it was last built (`./build.ts`).
 */
export function codeCompiler(): { name: string; buildStart(): void } {
  return {
    name: "flamingo:code-compiler",
    buildStart() {
      buildCompiler();
    },
  };
}
