import { defineConfig } from "vite";
import { cloudflare } from "@cloudflare/vite-plugin";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import viteReact, { reactCompilerPreset } from "@vitejs/plugin-react";
import babel from "@rolldown/plugin-babel";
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
    cloudflare({
      viteEnvironment: { name: "ssr" },
      persistState: e2eStateDir ? { path: e2eStateDir } : undefined,
      inspectorPort: e2eStateDir ? false : undefined,
    }),
    tanstackStart(),
    viteReact(),
    // React Compiler memoizes components and hooks, so they carry no hand-written useMemo/useCallback.
    // A component it cannot compile (for example one holding a `try`/`finally`; see `lib/pending.ts`)
    // fails the build instead of silently losing its memoization.
    babel({ presets: [reactCompilerPreset({ panicThreshold: "all_errors" })] }),
    tailwindcss(),
  ],
});
