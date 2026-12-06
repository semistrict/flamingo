/**
 * Build `extensions/comments/dist/` (sidebar.html + sidebar.js, composer.html + composer.js)
 * and optionally pack a deterministic `.tar.gz` deployable artifact (`--pack`).
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { packTarGz, sha256Hex, type TarEntry } from "@flamingo/core";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIST = join(ROOT, "dist");
const ARTIFACT_DIR = join(ROOT, "dist-artifact");

const SIDEBAR_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Comments</title>
<style>
  * { box-sizing: border-box; }
  html, body {
    margin: 0; height: 100%; overflow: hidden;
    background: var(--background, oklch(0.145 0.014 264));
    color: var(--foreground, oklch(0.955 0.008 264));
    font-family: var(--font-sans, "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif);
    font-size: 13px; line-height: 1.45; -webkit-font-smoothing: antialiased;
  }
  .shell { height: 100%; display: flex; flex-direction: column; }
  .drawer-header {
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
    padding: 11px 14px; border-bottom: 1px solid var(--border, oklch(0.29 0.024 264));
  }
  .drawer-title { font-size: 13px; font-weight: 600; letter-spacing: -0.01em; }
  .drawer-actions { display: flex; align-items: center; gap: 4px; }
  .ghost-btn {
    all: unset; display: inline-flex; align-items: center; justify-content: center; gap: 5px;
    height: 26px; min-width: 26px; padding: 0 7px; border-radius: min(var(--radius, 0.625rem), 7px);
    color: var(--muted-foreground, oklch(0.68 0.024 264)); font-family: inherit; font-size: 12px;
    font-weight: 500; cursor: pointer; transition: background 110ms ease, color 110ms ease;
  }
  .ghost-btn:hover { background: var(--accent, oklch(0.26 0.026 264)); color: var(--accent-foreground, var(--foreground)); }
  .ghost-btn.icon-only { padding: 0; width: 26px; }
  .btn-secondary {
    all: unset; display: inline-flex; align-items: center; justify-content: center; gap: 5px;
    padding: 4px 10px; border-radius: min(var(--radius, 0.625rem), 7px);
    background: var(--secondary, oklch(0.24 0.022 264)); border: 1px solid var(--border, oklch(0.29 0.024 264));
    color: var(--secondary-foreground, var(--foreground)); font-family: inherit; font-size: 12px;
    font-weight: 500; cursor: pointer;
  }
  .btn-secondary:hover { background: var(--accent, oklch(0.26 0.026 264)); }
  .btn-primary {
    all: unset; display: inline-flex; align-items: center; justify-content: center; gap: 5px;
    padding: 4px 11px; border-radius: min(var(--radius, 0.625rem), 7px);
    background: var(--primary, oklch(0.69 0.21 355)); color: var(--primary-foreground, #fff);
    font-family: inherit; font-size: 12px; font-weight: 600; cursor: pointer;
  }
  .btn-primary:hover { opacity: 0.9; }
  .drawer-bar {
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
    padding: 7px 14px; border-bottom: 1px solid color-mix(in oklch, var(--border, oklch(0.29 0.024 264)) 70%, transparent);
  }
  .tabs {
    display: inline-flex; align-items: center; gap: 2px; padding: 2px;
    border-radius: min(var(--radius, 0.625rem), 8px); background: var(--muted, oklch(0.22 0.018 264));
  }
  .tab {
    all: unset; padding: 3px 9px; border-radius: calc(min(var(--radius, 0.625rem), 8px) - 2px);
    font-family: inherit; font-size: 11.5px; font-weight: 500;
    color: var(--muted-foreground, oklch(0.68 0.024 264)); cursor: pointer;
  }
  .tab:hover { color: var(--foreground); }
  .tab.active {
    background: var(--card, oklch(0.185 0.018 264)); color: var(--card-foreground, var(--foreground));
    box-shadow: 0 1px 2px rgba(0,0,0,0.14);
  }
  .scope-btn {
    all: unset; font-family: inherit; font-size: 11.5px; font-weight: 500;
    color: var(--muted-foreground, oklch(0.68 0.024 264)); cursor: pointer;
    padding: 3px 7px; border-radius: min(var(--radius, 0.625rem), 6px);
  }
  .scope-btn:hover { background: var(--accent, oklch(0.26 0.026 264)); color: var(--accent-foreground, var(--foreground)); }
  .drawer-list { flex: 1; overflow-y: auto; padding: 12px; display: flex; flex-direction: column; gap: 10px; }
  .empty {
    padding: 36px 20px; text-align: center; color: var(--muted-foreground, oklch(0.68 0.024 264));
    font-size: 12.5px; line-height: 1.55; display: flex; flex-direction: column; align-items: center; gap: 8px;
  }
  .empty-icon {
    width: 34px; height: 34px; border-radius: 999px; background: var(--muted, oklch(0.22 0.018 264));
    display: inline-flex; align-items: center; justify-content: center;
  }
  .card {
    background: var(--card, oklch(0.185 0.018 264)); color: var(--card-foreground, var(--foreground));
    border: 1px solid var(--border, oklch(0.29 0.024 264)); border-radius: var(--radius, 0.625rem);
    padding: 12px; display: flex; flex-direction: column; gap: 10px; cursor: pointer;
    transition: border-color 140ms ease, box-shadow 140ms ease;
  }
  .card:hover { border-color: color-mix(in oklch, var(--primary, #f472b6) 35%, var(--border, #444)); }
  .card.active {
    border-color: color-mix(in oklch, var(--primary, #f472b6) 60%, var(--border, #444));
    box-shadow: 0 0 0 1px color-mix(in oklch, var(--primary, #f472b6) 20%, transparent);
  }
  .card-anchor {
    display: flex; align-items: center; justify-content: space-between; gap: 6px;
    font-size: 11.5px; color: var(--muted-foreground, oklch(0.68 0.024 264));
    border-left: 2px solid var(--warning, oklch(0.77 0.16 70)); padding: 2px 8px; border-radius: 0 4px 4px 0;
    background: color-mix(in oklch, var(--warning, #fbbf24) 8%, transparent);
  }
  .card-anchor.point { border-left-color: var(--primary, oklch(0.69 0.21 355)); background: color-mix(in oklch, var(--primary, #f472b6) 9%, transparent); }
  .card-anchor.page { border-left-color: var(--info, oklch(0.68 0.16 250)); background: color-mix(in oklch, var(--info, #38bdf8) 8%, transparent); }
  .anchor-left { display: inline-flex; align-items: center; gap: 5px; min-width: 0; flex: 1; }
  .anchor-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .detached-tag {
    font-size: 10px; font-weight: 500; color: var(--warning, oklch(0.77 0.16 70));
    background: color-mix(in oklch, var(--warning, #fbbf24) 15%, transparent);
    padding: 1px 6px; border-radius: 999px; flex-shrink: 0;
  }
  .msg { position: relative; display: flex; flex-direction: column; gap: 5px; }
  .msg-head { display: flex; align-items: center; justify-content: space-between; gap: 6px; min-height: 22px; }
  .msg-author { display: flex; align-items: center; gap: 7px; min-width: 0; }
  .avatar {
    width: 21px; height: 21px; border-radius: 999px; display: inline-flex; align-items: center;
    justify-content: center; font-size: 9.5px; font-weight: 700;
    color: var(--primary-foreground, #fff); flex-shrink: 0; letter-spacing: -0.02em;
  }
  .author-name { font-size: 12.5px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .agent-pill {
    font-size: 9.5px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em;
    padding: 1px 5px; border-radius: 999px;
    background: color-mix(in oklch, var(--primary, #f472b6) 16%, transparent);
    color: var(--primary, oklch(0.69 0.21 355));
    border: 1px solid color-mix(in oklch, var(--primary, #f472b6) 32%, transparent); flex-shrink: 0;
  }
  .time { font-size: 11px; color: var(--muted-foreground, oklch(0.68 0.024 264)); flex-shrink: 0; }
  .msg-tools {
    position: absolute; top: -4px; right: -2px; display: inline-flex; align-items: center; gap: 1px; padding: 2px;
    border-radius: min(var(--radius, 0.625rem), 7px);
    background: var(--popover, oklch(0.195 0.02 264)); border: 1px solid var(--border, oklch(0.29 0.024 264));
    box-shadow: 0 4px 12px rgba(0,0,0,0.16); opacity: 0; pointer-events: none; transition: opacity 100ms ease;
  }
  .msg:hover .msg-tools, .msg:focus-within .msg-tools { opacity: 1; pointer-events: auto; }
  .tool-btn {
    all: unset; width: 22px; height: 22px; border-radius: calc(min(var(--radius, 0.625rem), 7px) - 2px);
    display: inline-flex; align-items: center; justify-content: center;
    color: var(--muted-foreground, oklch(0.68 0.024 264)); cursor: pointer;
  }
  .tool-btn:hover { background: var(--accent, oklch(0.26 0.026 264)); color: var(--accent-foreground, var(--popover-foreground)); }
  .tool-btn.resolve:hover { color: var(--success, oklch(0.72 0.17 155)); background: color-mix(in oklch, var(--success, #34d399) 14%, transparent); }
  .tool-btn.danger:hover { color: var(--destructive, oklch(0.64 0.21 18)); background: color-mix(in oklch, var(--destructive, #fb7185) 14%, transparent); }
  .msg-body { font-size: 13px; line-height: 1.5; white-space: pre-wrap; word-break: break-word; padding-left: 28px; }
  .mention { padding: 0 4px; border-radius: 4px; font-weight: 500; background: color-mix(in oklch, var(--info, #38bdf8) 15%, transparent); color: var(--info, oklch(0.68 0.16 250)); }
  .mention.agent { background: color-mix(in oklch, var(--primary, #f472b6) 16%, transparent); color: var(--primary, oklch(0.69 0.21 355)); }
  .reactions { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; padding-left: 28px; margin-top: 2px; }
  .react-pill {
    all: unset; display: inline-flex; align-items: center; gap: 4px; padding: 2px 7px; border-radius: 999px;
    font-family: inherit; font-size: 11.5px; font-variant-numeric: tabular-nums;
    background: var(--secondary, oklch(0.24 0.022 264)); border: 1px solid var(--border, oklch(0.29 0.024 264));
    color: var(--secondary-foreground, var(--foreground)); cursor: pointer;
  }
  .react-pill:hover { background: var(--accent, oklch(0.26 0.026 264)); }
  .react-pill.mine {
    background: color-mix(in oklch, var(--primary, #f472b6) 15%, transparent);
    border-color: color-mix(in oklch, var(--primary, #f472b6) 45%, transparent);
  }
  .react-add {
    all: unset; display: inline-flex; align-items: center; justify-content: center; width: 22px; height: 22px;
    border-radius: 999px; color: var(--muted-foreground, oklch(0.68 0.024 264)); cursor: pointer;
  }
  .react-add:hover { background: var(--accent, oklch(0.26 0.026 264)); color: var(--foreground); }
  .replies {
    display: flex; flex-direction: column; gap: 10px; margin-left: 10px; padding-left: 14px; padding-top: 2px;
    border-left: 1.5px solid var(--border, oklch(0.29 0.024 264));
  }
  .reply-wrap {
    display: flex; align-items: flex-end; gap: 7px; padding-top: 8px;
    border-top: 1px solid color-mix(in oklch, var(--border, oklch(0.29 0.024 264)) 65%, transparent);
  }
  .reply-box {
    flex: 1; display: flex; align-items: flex-end; gap: 6px;
    background: var(--background, oklch(0.145 0.014 264)); border: 1px solid var(--input, oklch(0.27 0.022 264));
    border-radius: min(var(--radius, 0.625rem), 10px); padding: 5px 6px 5px 9px;
  }
  .reply-box:focus-within {
    border-color: var(--ring, var(--primary, #f472b6));
    box-shadow: 0 0 0 2px color-mix(in oklch, var(--ring, var(--primary, #f472b6)) 18%, transparent);
  }
  .reply-ta {
    flex: 1; border: 0; background: transparent; color: var(--foreground);
    font-family: inherit; font-size: 12.5px; line-height: 1.4; min-height: 22px; max-height: 110px;
    resize: none; outline: none; padding: 2px 0;
  }
  .reply-ta::placeholder, .ta::placeholder, .emoji-input::placeholder { color: var(--muted-foreground, oklch(0.68 0.024 264)); }
  .send-circle {
    all: unset; width: 24px; height: 24px; border-radius: 999px; flex-shrink: 0;
    display: inline-flex; align-items: center; justify-content: center;
    background: var(--primary, oklch(0.69 0.21 355)); color: var(--primary-foreground, #fff); cursor: pointer;
  }
  .send-circle:disabled { background: var(--muted, oklch(0.22 0.018 264)); color: var(--muted-foreground); cursor: default; opacity: 0.65; }
  .edit-wrap { padding-left: 28px; display: flex; flex-direction: column; gap: 6px; }
  .row-end { display: flex; justify-content: flex-end; gap: 6px; }
  .ta {
    width: 100%; min-height: 44px; resize: vertical; border-radius: min(var(--radius, 0.625rem), 8px);
    border: 1px solid var(--input, oklch(0.27 0.022 264)); background: var(--background); color: var(--foreground);
    font-family: inherit; font-size: 12.5px; padding: 7px 9px; outline: none;
  }
  .mention-menu {
    position: fixed; min-width: 200px; max-width: 280px; background: var(--popover, oklch(0.195 0.02 264));
    color: var(--popover-foreground, var(--foreground)); border: 1px solid var(--border);
    border-radius: min(var(--radius, 0.625rem), 10px); box-shadow: 0 12px 28px rgba(0,0,0,0.26);
    padding: 4px; display: none; flex-direction: column; gap: 2px; z-index: 20;
  }
  .mention-menu.open { display: flex; }
  .mention-opt {
    all: unset; display: flex; align-items: center; justify-content: space-between; gap: 8px;
    padding: 6px 8px; border-radius: 6px; cursor: pointer; font-size: 12px;
  }
  .mention-opt:hover, .mention-opt.selected { background: var(--accent, oklch(0.26 0.026 264)); color: var(--accent-foreground, var(--foreground)); }
  .mention-meta { display: inline-flex; align-items: center; gap: 5px; font-size: 11px; color: var(--muted-foreground); }
  .emoji-pop {
    position: fixed; background: var(--popover, oklch(0.195 0.02 264)); color: var(--popover-foreground, var(--foreground));
    border: 1px solid var(--border); border-radius: min(var(--radius, 0.625rem), 10px);
    box-shadow: 0 12px 30px rgba(0,0,0,0.26); padding: 8px; display: none; flex-direction: column; gap: 6px;
    width: 238px; z-index: 25;
  }
  .emoji-pop.open { display: flex; }
  .emoji-grid { display: flex; flex-wrap: wrap; gap: 3px; }
  .emoji-btn { all: unset; width: 26px; height: 26px; border-radius: 6px; display: inline-flex; align-items: center; justify-content: center; font-size: 15px; cursor: pointer; }
  .emoji-btn:hover { background: var(--accent, oklch(0.26 0.026 264)); }
  .emoji-input {
    width: 100%; padding: 5px 8px; border-radius: 7px; border: 1px solid var(--input);
    background: var(--background); color: var(--foreground); font-family: inherit; font-size: 12px; outline: none;
  }
  .toast {
    position: fixed; bottom: 12px; left: 12px; right: 12px; padding: 7px 12px; border-radius: 999px;
    background: var(--destructive, oklch(0.64 0.21 18)); color: var(--destructive-foreground, #fff);
    font-size: 12px; font-weight: 500; text-align: center; display: none; z-index: 30;
  }
  .toast.open { display: block; }
</style>
</head>
<body>
<div class="shell">
  <div id="drawer-header" class="drawer-header"></div>
  <div id="drawer-bar" class="drawer-bar"></div>
  <div id="drawer-list" class="drawer-list"></div>
</div>
<div id="mention-menu" class="mention-menu"></div>
<div id="emoji-pop" class="emoji-pop"></div>
<div id="toast" class="toast"></div>
<script type="module" src="./sidebar.js"></script>
</body>
</html>
`;

const COMPOSER_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Add Comment</title>
<style>
  * { box-sizing: border-box; }
  html, body {
    margin: 0; height: 100%; overflow: hidden;
    background: var(--popover, oklch(0.195 0.02 264));
    color: var(--popover-foreground, oklch(0.955 0.008 264));
    font-family: var(--font-sans, "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif);
    font-size: 13px; -webkit-font-smoothing: antialiased;
  }
  #app { height: 100%; padding: 10px 12px; display: flex; flex-direction: column; gap: 8px; position: relative; }
  .quote {
    display: flex; align-items: center; gap: 6px; font-size: 11.5px;
    color: var(--muted-foreground, oklch(0.68 0.024 264));
    border-left: 2px solid var(--warning, oklch(0.77 0.16 70)); padding: 2px 8px;
    background: color-mix(in oklch, var(--warning, #fbbf24) 9%, transparent);
    border-radius: 0 4px 4px 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex-shrink: 0;
  }
  .quote.point { border-left-color: var(--primary, oklch(0.69 0.21 355)); background: color-mix(in oklch, var(--primary, #f472b6) 10%, transparent); }
  .quote.page { border-left-color: var(--info, oklch(0.68 0.16 250)); background: color-mix(in oklch, var(--info, #38bdf8) 10%, transparent); }
  .ta {
    flex: 1; width: 100%; resize: none; border-radius: min(var(--radius, 0.625rem), 8px);
    border: 1px solid var(--input, oklch(0.27 0.022 264));
    background: var(--background, oklch(0.145 0.014 264));
    color: var(--foreground, oklch(0.955 0.008 264));
    font-family: inherit; font-size: 12.5px; line-height: 1.45; padding: 7px 9px; outline: none;
  }
  .ta:focus { border-color: var(--ring, var(--primary, #f472b6)); box-shadow: 0 0 0 2px color-mix(in oklch, var(--ring, var(--primary, #f472b6)) 18%, transparent); }
  .ta::placeholder { color: var(--muted-foreground, oklch(0.68 0.024 264)); }
  .row { display: flex; align-items: center; justify-content: space-between; gap: 6px; flex-shrink: 0; }
  .hint { font-size: 10.5px; color: var(--muted-foreground, oklch(0.68 0.024 264)); }
  .btns { display: flex; align-items: center; gap: 5px; }
  .btn-secondary {
    all: unset; padding: 4px 10px; border-radius: min(var(--radius, 0.625rem), 7px);
    background: var(--secondary, oklch(0.24 0.022 264)); border: 1px solid var(--border, oklch(0.29 0.024 264));
    color: var(--secondary-foreground, var(--foreground)); font-family: inherit; font-size: 12px; font-weight: 500; cursor: pointer;
  }
  .btn-primary {
    all: unset; padding: 4px 11px; border-radius: min(var(--radius, 0.625rem), 7px);
    background: var(--primary, oklch(0.69 0.21 355)); color: var(--primary-foreground, #fff);
    font-family: inherit; font-size: 12px; font-weight: 600; cursor: pointer;
  }
  .btn-primary:disabled { opacity: 0.45; }
  .mention-menu {
    position: absolute; left: 12px; right: 12px; bottom: 44px; max-height: 112px; overflow-y: auto;
    background: var(--popover, oklch(0.195 0.02 264)); border: 1px solid var(--border);
    border-radius: 8px; box-shadow: 0 10px 24px rgba(0,0,0,0.3); padding: 4px; display: none;
    flex-direction: column; gap: 2px; z-index: 10;
  }
  .mention-menu.open { display: flex; }
  .mention-opt { all: unset; display: flex; align-items: center; justify-content: space-between; padding: 5px 8px; border-radius: 6px; cursor: pointer; font-size: 12px; }
  .mention-opt:hover, .mention-opt.selected { background: var(--accent, oklch(0.26 0.026 264)); }
  .mention-meta { display: inline-flex; align-items: center; gap: 5px; font-size: 11px; color: var(--muted-foreground); }
  .agent-pill { font-size: 9px; font-weight: 600; text-transform: uppercase; padding: 1px 4px; border-radius: 999px; background: color-mix(in oklch, var(--primary, #f472b6) 16%, transparent); color: var(--primary); }
</style>
</head>
<body>
<div id="app"></div>
<script type="module" src="./composer.js"></script>
</body>
</html>
`;

await mkdir(DIST, { recursive: true });
const entries: ReadonlyArray<readonly [string, string]> = [
  [join(ROOT, "src/sidebar.ts"), "sidebar.js"],
  [join(ROOT, "src/composer.ts"), "composer.js"],
];
for (const [i, [entry, fileName]] of entries.entries()) {
  await build({
    configFile: false,
    logLevel: "warn",
    resolve: { tsconfigPaths: true },
    build: {
      outDir: DIST,
      emptyOutDir: i === 0,
      target: "es2022",
      minify: true,
      lib: { entry, formats: ["es"], fileName: () => fileName },
    },
  });
}

await writeFile(join(DIST, "sidebar.html"), SIDEBAR_HTML, "utf8");
await writeFile(join(DIST, "composer.html"), COMPOSER_HTML, "utf8");

if (process.argv.includes("--pack")) {
  await mkdir(ARTIFACT_DIR, { recursive: true });
  const manifest = JSON.parse(await readFile(join(ROOT, "manifest.json"), "utf8")) as {
    id: string;
    version: string;
  };
  const entries: TarEntry[] = [
    { path: "manifest.json", bytes: new Uint8Array(await readFile(join(ROOT, "manifest.json"))) },
    { path: "rules.flg", bytes: new Uint8Array(await readFile(join(ROOT, "rules.flg"))) },
    { path: "agent-guide.md", bytes: new Uint8Array(await readFile(join(ROOT, "agent-guide.md"))) },
    { path: "dist/sidebar.html", bytes: new Uint8Array(await readFile(join(DIST, "sidebar.html"))) },
    { path: "dist/sidebar.js", bytes: new Uint8Array(await readFile(join(DIST, "sidebar.js"))) },
    { path: "dist/composer.html", bytes: new Uint8Array(await readFile(join(DIST, "composer.html"))) },
    { path: "dist/composer.js", bytes: new Uint8Array(await readFile(join(DIST, "composer.js"))) },
  ];
  const tarball = await packTarGz(entries);
  const sha = await sha256Hex(tarball);
  const outName = `flamingo-ext-${manifest.id}-v${manifest.version}.tar.gz`;
  const outPath = join(ARTIFACT_DIR, outName);
  await writeFile(outPath, tarball);
  console.log(JSON.stringify({ artifact: outPath, bytes: tarball.byteLength, sha256: sha }, null, 2));
}
