/**
 * Build the browser bundles the Worker serves to hosted sites and sandboxed extensions
 * (embedded with `?raw` imports):
 * - `dist-browser/shell.js`: the site shell's script (classic script, IIFE).
 * - `dist-browser/client.js`: the Flamingo client SDK for sandboxed pages (ES module).
 * - `dist-browser/page-bridge.js`: generic Cap'n Web Page Bridge for sandboxed pages (IIFE).
 * - `dist-browser/extension-sdk.js`: the Cap'n Web SDK for sandboxed extensions (ES module).
 * - `dist-browser/preview-runtime.js`: ARIA snapshot + ref runtime injected into headless preview frames (IIFE).
 * Each is built separately so none needs shared chunks.
 */
import { build, type InlineConfig } from "vite";

const entries: Array<{ entry: string; fileName: string; format: "iife" | "es"; name?: string }> = [
  { entry: "src/browser/shell.ts", fileName: "shell.js", format: "iife" },
  { entry: "src/browser/client.ts", fileName: "client.js", format: "es" },
  { entry: "src/browser/page-bridge.ts", fileName: "page-bridge.js", format: "iife" },
  { entry: "src/browser/extension-sdk.ts", fileName: "extension-sdk.js", format: "es" },
  { entry: "src/browser/preview-runtime.ts", fileName: "preview-runtime.js", format: "iife", name: "__FlamingoPreviewBundle" },
];

for (const [i, { entry, fileName, format, name }] of entries.entries()) {
  const config: InlineConfig = {
    configFile: false,
    logLevel: "warn",
    resolve: { tsconfigPaths: true },
    build: {
      outDir: "dist-browser",
      emptyOutDir: i === 0,
      target: "es2022",
      minify: true,
      lib: { entry, formats: [format], name: name ?? "FlamingoShell", fileName: () => fileName },
    },
  };
  await build(config);
}
