/**
 * Build the browser bundles the Worker serves to hosted sites (embedded with `?raw` imports):
 * - `dist-browser/shell.js`: the site shell's script (classic script, IIFE).
 * - `dist-browser/embed.js`: the shell's script for a page shown inside another app (IIFE).
 * - `dist-browser/sandbox-bootstrap.js`: inline `<head>` bootstrap for sandboxed pages (IIFE).
 * - `dist-browser/client.js`: the Flamingo client SDK for sandboxed pages (ES module).
 * - `dist-browser/page-bridge.js`: generic Cap'n Web Page Bridge for sandboxed pages (IIFE).
 * - `dist-browser/preview-runtime.js`: ARIA snapshot + ref runtime injected into headless preview frames (IIFE).
 * - `dist-browser/ui.js`: Flamingo Hosted-Page UI Kit custom elements & helpers (ES module).
 * - `dist-browser/ui.css.txt`: Flamingo Hosted-Page UI Kit theme-integrated CSS primitives (minified).
 * Each is built separately so none needs shared chunks.
 */
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { build, type InlineConfig } from "vite";

const entries: Array<{
  entry: string;
  fileName: string;
  format: "iife" | "es";
  name?: string;
  alias?: Record<string, string>;
}> = [
  { entry: "src/browser/shell.ts", fileName: "shell.js", format: "iife" },
  { entry: "src/browser/embed.ts", fileName: "embed.js", format: "iife" },
  {
    entry: "src/browser/sandbox-bootstrap.ts",
    fileName: "sandbox-bootstrap.js",
    format: "iife",
    name: "__flBoot",
    // Resolve `@flamingo/protocol` straight to `page.ts` so the inline `<head>` bootstrap never pulls Zod.
    alias: { "@flamingo/protocol": resolve("../../packages/protocol/src/page.ts") },
  },
  { entry: "src/browser/client.ts", fileName: "client.js", format: "es" },
  { entry: "src/browser/page-bridge.ts", fileName: "page-bridge.js", format: "iife" },
  { entry: "src/browser/preview-runtime.ts", fileName: "preview-runtime.js", format: "iife", name: "__FlamingoPreviewBundle" },
  { entry: "src/browser/ui-kit.ts", fileName: "ui.js", format: "es" },
];

for (const [i, { entry, fileName, format, name, alias }] of entries.entries()) {
  const config: InlineConfig = {
    configFile: false,
    logLevel: "warn",
    resolve: { tsconfigPaths: true, ...(alias ? { alias } : {}) },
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

// A text asset keeps Vitest's CSS stub from replacing the minified stylesheet with an empty module.
const cssResult = await build({
  configFile: false,
  logLevel: "warn",
  publicDir: false,
  build: {
    write: false,
    cssMinify: true,
    rollupOptions: {
      input: "src/browser/ui-kit.css",
    },
  },
});

const outputs = Array.isArray(cssResult) ? cssResult : [cssResult];
let minifiedCss: string | null = null;
for (const out of outputs) {
  if (!("output" in out)) continue;
  for (const item of out.output) {
    if (item.type === "asset" && item.fileName.endsWith(".css")) {
      minifiedCss = typeof item.source === "string" ? item.source : new TextDecoder().decode(item.source);
    }
  }
}
if (!minifiedCss) {
  throw new Error("Failed to emit minified dist-browser/ui.css.txt from src/browser/ui-kit.css");
}
await writeFile("dist-browser/ui.css.txt", minifiedCss, "utf8");
