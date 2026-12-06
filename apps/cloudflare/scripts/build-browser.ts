/**
 * Build the browser bundles the Worker serves to hosted sites (embedded with `?raw` imports):
 * - `dist-browser/shell.js`: the site shell's script (classic script, IIFE).
 * - `dist-browser/client.js`: the Flamingo client SDK for sandboxed pages (ES module).
 * Each is built separately so neither needs shared chunks.
 */
import { build, type InlineConfig } from "vite";

const entries: Array<{ entry: string; fileName: string; format: "iife" | "es" }> = [
  { entry: "src/browser/shell.ts", fileName: "shell.js", format: "iife" },
  { entry: "src/browser/client.ts", fileName: "client.js", format: "es" },
  { entry: "src/browser/comments-frame.ts", fileName: "comments-frame.js", format: "iife" },
];

for (const [i, { entry, fileName, format }] of entries.entries()) {
  const config: InlineConfig = {
    configFile: false,
    logLevel: "warn",
    resolve: { tsconfigPaths: true },
    build: {
      outDir: "dist-browser",
      emptyOutDir: i === 0,
      target: "es2022",
      minify: true,
      lib: { entry, formats: [format], name: "FlamingoShell", fileName: () => fileName },
    },
  };
  await build(config);
}
