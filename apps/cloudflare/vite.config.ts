import { defineConfig } from "vite";
import { cloudflare } from "@cloudflare/vite-plugin";
import { codeCompiler } from "@flamingo/code-compiler/vite";
import { examples } from "@flamingo/examples/vite";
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
  plugins: [
    // Builds the code compiler's wasm (Rust), which the Worker bundles, when its sources changed.
    codeCompiler(),
    // Extracts `examples/` from the commit being built, which the Worker bundles and imports into orgs.
    examples(),
    cloudflare({
      viteEnvironment: { name: "ssr" },
      persistState: e2eStateDir ? { path: e2eStateDir } : undefined,
      inspectorPort: e2eStateDir ? false : undefined,
    }),
    tanstackStart(),
    viteReact(),
    tailwindcss(),
  ],
});
