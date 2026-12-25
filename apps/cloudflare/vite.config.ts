import { defineConfig } from "vite";
import { cloudflare } from "@cloudflare/vite-plugin";
import { codeCompiler } from "@flamingo/code-compiler/vite";
import { functionsRunLater } from "@flamingo/react/vite";
import { templates } from "@flamingo/templates/vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import viteReact from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

/**
 * Set by the end-to-end tests for each Worker they start: where it keeps its Durable Object and R2
 * state (default `.cloudflare/state`). Several run at once, so they also go without the inspector
 * (whose default port they would race for).
 */
const e2eStateDir = process.env.FLAMINGO_STATE_DIR;

export default defineConfig({
  resolve: {
    tsconfigPaths: true,
  },
  // Modules, so that the code highlighter's worker loads its parts as it needs them, not every language at once.
  worker: { format: "es" },
  plugins: [
    // Builds the code compiler's wasm (Rust), which the Worker bundles, when its sources changed.
    codeCompiler(),
    // Extracts `templates/` from the commit being built, which the Worker bundles and imports into orgs.
    templates(),
    cloudflare({
      viteEnvironment: { name: "ssr" },
      persistState: e2eStateDir ? { path: e2eStateDir } : undefined,
      inspectorPort: e2eStateDir ? false : undefined,
    }),
    tanstackStart(),
    functionsRunLater(),
    // A component React Compiler cannot compile fails the build: nobody would notice that it remembers nothing.
    viteReact({ compiler: { panicThreshold: "all_errors" } }),
    tailwindcss(),
  ],
});
