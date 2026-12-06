import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { packTarGz, sha256Hex } from "@flamingo/core";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const DIST = join(ROOT, "dist");
const ARTIFACT_DIR = join(ROOT, "dist-artifact");

const SIDEBAR_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Approvals</title>
<style>
  * { box-sizing: border-box; }
  html, body {
    margin: 0; height: 100%; overflow: hidden;
    background: var(--card, oklch(0.175 0.018 264));
    color: var(--foreground, oklch(0.955 0.008 264));
    font-family: var(--font-sans, "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif);
    font-size: 13px; -webkit-font-smoothing: antialiased;
  }
  .shell { display: flex; flex-direction: column; height: 100%; }
  .header {
    display: flex; align-items: center; justify-content: space-between;
    padding: 12px 14px; border-bottom: 1px solid var(--border, oklch(0.28 0.02 264));
  }
  .title { font-size: 13.5px; font-weight: 600; letter-spacing: -0.01em; }
  .icon-btn {
    all: unset; width: 26px; height: 26px; border-radius: 7px; cursor: pointer;
    display: inline-flex; align-items: center; justify-content: center;
    color: var(--muted-foreground, oklch(0.68 0.024 264));
  }
  .icon-btn:hover { background: var(--accent, oklch(0.25 0.02 264)); color: var(--foreground); }
  .summary {
    padding: 8px 14px; font-size: 12px; color: var(--muted-foreground, oklch(0.68 0.024 264));
    border-bottom: 1px solid var(--border, oklch(0.28 0.02 264));
  }
  .composer {
    padding: 12px 14px; display: flex; flex-direction: column; gap: 8px;
    border-bottom: 1px solid var(--border, oklch(0.28 0.02 264));
  }
  textarea {
    width: 100%; resize: none; border-radius: min(var(--radius, 0.625rem), 8px);
    border: 1px solid var(--input, oklch(0.27 0.022 264));
    background: var(--background, oklch(0.145 0.014 264));
    color: var(--foreground, oklch(0.955 0.008 264));
    font-family: inherit; font-size: 12.5px; padding: 8px 10px; outline: none;
  }
  textarea:focus { border-color: var(--ring, var(--primary, #f472b6)); }
  .actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .btn {
    all: unset; display: inline-flex; align-items: center; justify-content: center; gap: 5px;
    padding: 6px 11px; border-radius: min(var(--radius, 0.625rem), 8px);
    font-size: 12px; font-weight: 600; cursor: pointer;
    border: 1px solid var(--border, oklch(0.29 0.024 264));
    background: var(--secondary, oklch(0.23 0.02 264));
    color: var(--secondary-foreground, var(--foreground));
  }
  .btn:hover { background: var(--accent, oklch(0.27 0.024 264)); }
  .btn:disabled { opacity: 0.5; cursor: default; }
  .btn.approve.active, .btn.approve:hover {
    background: color-mix(in oklch, #10b981 20%, transparent);
    border-color: color-mix(in oklch, #10b981 55%, transparent);
    color: #34d399;
  }
  .btn.changes.active, .btn.changes:hover {
    background: color-mix(in oklch, #f59e0b 20%, transparent);
    border-color: color-mix(in oklch, #f59e0b 55%, transparent);
    color: #fbbf24;
  }
  .btn.revoke { margin-left: auto; font-weight: 500; color: var(--muted-foreground); }
  .list { flex: 1; overflow-y: auto; padding: 10px 12px; display: flex; flex-direction: column; gap: 8px; }
  .empty { text-align: center; padding: 28px 12px; color: var(--muted-foreground); font-size: 12.5px; }
  .card {
    border: 1px solid var(--border, oklch(0.28 0.02 264));
    background: var(--background, oklch(0.145 0.014 264));
    border-radius: min(var(--radius, 0.625rem), 10px);
    padding: 10px 12px; display: flex; flex-direction: column; gap: 6px;
  }
  .card-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .who { display: flex; align-items: center; gap: 7px; min-width: 0; }
  .avatar {
    width: 22px; height: 22px; border-radius: 999px; color: #fff; font-size: 10px; font-weight: 700;
    display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0;
  }
  .name { font-weight: 600; font-size: 12.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .agent-pill {
    font-size: 9.5px; font-weight: 600; text-transform: uppercase; padding: 1px 5px;
    border-radius: 999px; background: color-mix(in oklch, var(--primary, #f472b6) 16%, transparent);
    color: var(--primary, #f472b6);
  }
  .status {
    font-size: 11px; font-weight: 600; padding: 2px 7px; border-radius: 999px; flex-shrink: 0;
  }
  .status.ok { background: color-mix(in oklch, #10b981 18%, transparent); color: #34d399; }
  .status.warn { background: color-mix(in oklch, #f59e0b 18%, transparent); color: #fbbf24; }
  .note { font-size: 12.5px; line-height: 1.45; white-space: pre-wrap; color: var(--foreground); }
  .meta { font-size: 11px; color: var(--muted-foreground); }
  .toast {
    position: fixed; bottom: 12px; left: 12px; right: 12px; padding: 7px 12px; border-radius: 999px;
    background: var(--destructive, #ef4444); color: #fff; font-size: 12px; text-align: center;
    display: none;
  }
  .toast.open { display: block; }
</style>
</head>
<body>
<div class="shell">
  <div class="header">
    <span class="title">Approvals</span>
    <button id="btn-close" class="icon-btn" title="Close">✕</button>
  </div>
  <div id="summary" class="summary">Loading…</div>
  <div class="composer">
    <textarea id="note" rows="2" placeholder="Optional review note…"></textarea>
    <div class="actions">
      <button id="btn-approve" class="btn approve">Approve</button>
      <button id="btn-changes" class="btn changes">Request changes</button>
      <button id="btn-revoke" class="btn revoke" style="display:none">Revoke</button>
    </div>
  </div>
  <div id="list" class="list"></div>
</div>
<div id="toast" class="toast"></div>
<script type="module" src="./sidebar.js"></script>
</body>
</html>
`;

await mkdir(DIST, { recursive: true });
await build({
  configFile: false,
  logLevel: "warn",
  resolve: { tsconfigPaths: true },
  build: {
    outDir: DIST,
    emptyOutDir: true,
    target: "es2022",
    minify: true,
    lib: { entry: join(ROOT, "src/sidebar.ts"), formats: ["es"], fileName: () => "sidebar.js" },
  },
});
await writeFile(join(DIST, "sidebar.html"), SIDEBAR_HTML, "utf8");

if (process.argv.includes("--pack")) {
  await mkdir(ARTIFACT_DIR, { recursive: true });
  const manifest = JSON.parse(await readFile(join(ROOT, "manifest.json"), "utf8")) as {
    id: string;
    version: string;
  };
  const tarFiles = [
    "manifest.json",
    "rules.flg",
    "agent-guide.md",
    "dist/sidebar.html",
    "dist/sidebar.js",
  ];
  const entries = await Promise.all(
    tarFiles.map(async (rel) => ({
      path: rel,
      bytes: new Uint8Array(await readFile(join(ROOT, rel))),
    })),
  );
  const gz = await packTarGz(entries);
  const sha = await sha256Hex(gz);
  const outPath = join(ARTIFACT_DIR, `flamingo-ext-${manifest.id}-v${manifest.version}.tar.gz`);
  await writeFile(outPath, gz);
  console.log(JSON.stringify({ artifact: outPath, bytes: gz.byteLength, sha256: sha }, null, 2));
}
