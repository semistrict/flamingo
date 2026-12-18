import { watch as fsWatch } from "node:fs";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { packTarGz, sha256Hex, type TarEntry } from "@flamingo/core";
import { ExtensionManifestSchema, FlamingoError } from "@flamingo/protocol";
import { printJson, requireDatabaseId, type CliCommand } from "../../cli-command.ts";
import { withProcessSignals } from "./shared.ts";

async function collectExtensionDirEntries(dir: string): Promise<{
  id: string;
  version: string;
  entries: TarEntry[];
}> {
  const absDir = resolve(dir);
  const manifestPath = join(absDir, "manifest.json");
  let rawManifest: unknown;
  try {
    rawManifest = JSON.parse(await readFile(manifestPath, "utf8"));
  } catch (err) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Could not read valid JSON from '${manifestPath}': ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const parsed = ExtensionManifestSchema.safeParse(rawManifest);
  if (!parsed.success) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Invalid manifest.json: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
    );
  }
  const manifest = parsed.data;
  const entries: TarEntry[] = [
    { path: "manifest.json", bytes: new Uint8Array(await readFile(manifestPath)) },
  ];

  const rulesFile = manifest.rulesFile ?? "rules.flg";
  try {
    entries.push({ path: rulesFile, bytes: new Uint8Array(await readFile(join(absDir, rulesFile))) });
  } catch {
    if (manifest.rulesFile) {
      throw new FlamingoError("NOT_FOUND", `Declared rulesFile '${rulesFile}' not found in '${absDir}'.`);
    }
  }

  const guideFile = manifest.agentGuideFile ?? "agent-guide.md";
  try {
    entries.push({ path: guideFile, bytes: new Uint8Array(await readFile(join(absDir, guideFile))) });
  } catch {
    if (manifest.agentGuideFile) {
      throw new FlamingoError("NOT_FOUND", `Declared agentGuideFile '${guideFile}' not found in '${absDir}'.`);
    }
  }

  const distDir = join(absDir, "dist");
  const walk = async (cur: string, relPrefix: string): Promise<void> => {
    const items = await readdir(cur, { withFileTypes: true });
    for (const item of items) {
      if (item.name.startsWith(".")) continue;
      const full = join(cur, item.name);
      const rel = relPrefix ? `${relPrefix}/${item.name}` : item.name;
      if (item.isDirectory()) {
        await walk(full, rel);
      } else if (item.isFile()) {
        entries.push({ path: `dist/${rel}`, bytes: new Uint8Array(await readFile(full)) });
      }
    }
  };
  try {
    await walk(distDir, "");
  } catch {
    throw new FlamingoError(
      "NOT_FOUND",
      `Missing 'dist/' directory inside '${absDir}'. Build your extension before packing.`,
    );
  }
  return { id: manifest.id, version: manifest.version, entries };
}

const extensionsInitCommand: CliCommand = {
  path: ["extensions", "init"],
  category: "Hosted Sites (flamingo:pages)",
  summary: "Scaffold a new standalone Flamingo site extension directory (manifest.json, rules.flg, dist/)",
  positionals: [{ name: "dir" }],
  options: {
    id: { type: "string", valueName: "id", description: "Extension ID (lowercase slug, e.g. 'notes')" },
    name: { type: "string", valueName: "name", description: "Human-readable display name" },
  },
  async run(ctx, { positionals: [dir], options }) {
    const absDir = resolve(ctx.cwd, dir!);
    const rawId =
      (typeof options.id === "string" && options.id.trim()) ||
      basename(absDir)
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, "-")
        .replace(/^[^a-z]+/, "")
        .slice(0, 32) ||
      "my-extension";
    const extId = rawId;
    const extName =
      (typeof options.name === "string" && options.name.trim()) ||
      extId
        .split(/[-_]+/)
        .filter(Boolean)
        .map((w) => w[0]!.toUpperCase() + w.slice(1))
        .join(" ");

    const manifest = {
      id: extId,
      name: extName,
      version: "0.1.0",
      description: `${extName} site extension for Flamingo hosted sites.`,
      surfaces: {
        topbar: { label: extName, icon: "puzzle", badge: true },
        sidebar: { entry: "sidebar.html", width: 340, pushOnDesktop: true, eager: false },
      },
      permissions: ["db:namespace", "viewer:identity", "page:scroll"],
      rulesFile: "rules.flg",
      agentGuideFile: "agent-guide.md",
    };

    const rules = `// Security Rules for ${extName} (\`ext:${extId}\`).
// Every top-level match block must be scoped to \`/ext:${extId}/...\`.

function isOrgMember() {
  return request.auth != null && request.auth.token.flamingo.org_member == true;
}

function isAuthorizedWriter() {
  return isOrgMember() && (
    request.auth.token.flamingo.extension == "${extId}"
    || (request.auth.token.flamingo.actor_agent != null && request.auth.token.flamingo.actor_agent.named == true)
  );
}

match /ext:${extId}/{itemId} {
  allow read: if isOrgMember();
  allow create: if isAuthorizedWriter()
    && request.resource.data.author is map
    && request.resource.data.author.id == request.auth.uid;
  allow update, delete: if isAuthorizedWriter()
    && resource.flamingo.owner_id == request.auth.uid;
}
`;

    const guide = `# ${extName} Extension (\`ext:${extId}\`)

## Collection
- \`ext:${extId}/{itemId}\` — stores items with server-stamped \`author: { "$actor": "caller" }\`.

## Agent Usage
- Query or watch \`ext:${extId}\` with \`records_query\` / \`records_watch\`.
- Pass a display name (\`--agent "<Name>"\` or MCP \`clientInfo.name\`) and set \`"author": { "$actor": "caller" }\` when creating records.
`;

    const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${extName}</title>
<style>
  * { box-sizing: border-box; }
  html, body {
    margin: 0; height: 100%; background: var(--card, #11131a); color: var(--foreground, #f4f4f6);
    font-family: var(--font-sans, system-ui, sans-serif); font-size: 13px;
  }
  .wrap { display: flex; flex-direction: column; height: 100%; padding: 14px; gap: 10px; }
  .head { display: flex; align-items: center; justify-content: space-between; font-weight: 600; }
  form { display: flex; gap: 6px; }
  input {
    flex: 1; padding: 6px 8px; border-radius: min(var(--radius, 8px), 8px);
    border: 1px solid var(--input, #2e3240); background: var(--background, #0c0e14); color: inherit;
  }
  button {
    padding: 6px 10px; border-radius: min(var(--radius, 8px), 8px); border: 0; cursor: pointer;
    background: var(--primary, #ec4899); color: var(--primary-foreground, #fff); font-weight: 600;
  }
  ul { list-style: none; padding: 0; margin: 0; display: flex; flex-direction: column; gap: 6px; overflow-y: auto; }
  li { padding: 8px 10px; border-radius: 8px; border: 1px solid var(--border, #262936); background: var(--background, #0c0e14); }
</style>
</head>
<body>
<div class="wrap">
  <div class="head"><span>${extName}</span><button id="close" type="button">✕</button></div>
  <form id="form"><input id="text" placeholder="Add an item…" required /><button type="submit">Add</button></form>
  <ul id="list"></ul>
</div>
<script type="module" src="./sidebar.js"></script>
</body>
</html>
`;

    const js = `import { connectExtensionHost } from "/__flamingo/extension-sdk.js";

const ext = await connectExtensionHost();
const info = await ext.info();
const db = ext.database();
const ui = ext.ui();
const items = new Map();

const listEl = document.getElementById("list");
const form = document.getElementById("form");
const input = document.getElementById("text");
document.getElementById("close").addEventListener("click", () => void ui.closeSidebar());

function render() {
  void ui.setBadge(items.size);
  listEl.replaceChildren(...[...items.values()].map((rec) => {
    const li = document.createElement("li");
    li.textContent = String(rec.data.text || "");
    return li;
  }));
}

form.addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const text = input.value.trim();
  if (!text) return;
  input.value = "";
  const created = await db.create(info.namespace, { text, author: { $actor: "caller" } });
  items.set(created.id, created);
  render();
});

await ext.subscribe(
  { op: "subscribe", subId: "main", collection: info.namespace, limit: 100, includeInitial: true },
  (frame) => {
    if (frame.op === "snapshot") {
      items.clear();
      for (const r of frame.records) items.set(r.id, r);
      render();
    } else if (frame.op === "event") {
      if (frame.event === "delete" || frame.event === "leave") items.delete(frame.record.id);
      else items.set(frame.record.id, frame.record);
      render();
    }
  },
);
`;

    await mkdir(join(absDir, "dist"), { recursive: true });
    await Promise.all([
      writeFile(join(absDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8"),
      writeFile(join(absDir, "rules.flg"), rules, "utf8"),
      writeFile(join(absDir, "agent-guide.md"), guide, "utf8"),
      writeFile(join(absDir, "dist", "sidebar.html"), html, "utf8"),
      writeFile(join(absDir, "dist", "sidebar.js"), js, "utf8"),
    ]);

    printJson(ctx.io, {
      dir: absDir,
      id: extId,
      name: extName,
      files: ["manifest.json", "rules.flg", "agent-guide.md", "dist/sidebar.html", "dist/sidebar.js"],
      next: `npx @semistrict/flamingo extensions push ${dir} --db <databaseId>`,
    });
  },
};

const extensionsPackCommand: CliCommand = {
  path: ["extensions", "pack"],
  category: "Hosted Sites (flamingo:pages)",
  summary: "Pack an extension directory (manifest.json + dist/) into a deployable .tar.gz artifact",
  positionals: [{ name: "dir" }],
  options: {
    out: { type: "string", valueName: "file", description: "Output .tar.gz file path" },
  },
  async run(ctx, { positionals: [dir], options }) {
    const { id, version, entries } = await collectExtensionDirEntries(resolve(ctx.cwd, dir!));
    const tarball = await packTarGz(entries);
    const sha256 = await sha256Hex(tarball);
    const outPath =
      typeof options.out === "string"
        ? resolve(ctx.cwd, options.out)
        : resolve(ctx.cwd, dir!, `flamingo-ext-${id}-v${version}.tar.gz`);
    await mkdir(dirname(outPath), { recursive: true });
    await writeFile(outPath, tarball);
    printJson(ctx.io, { id, version, artifact: outPath, bytes: tarball.byteLength, sha256 });
  },
};

const extensionsPushCommand: CliCommand = {
  path: ["extensions", "push"],
  category: "Hosted Sites (flamingo:pages)",
  summary: "Pack & upload a local extension directory or .tar.gz tarball to a database (or --org-wide)",
  positionals: [{ name: "path" }],
  options: {
    "org-wide": {
      type: "boolean",
      description: "Install across every database in the organization (requires org admin)",
    },
    watch: {
      type: "boolean",
      description: "Watch an extension directory and re-pack & push automatically on save",
    },
  },
  async run(ctx, { positionals: [targetPath], options }) {
    const absPath = resolve(ctx.cwd, targetPath!);
    const st = await stat(absPath);
    const orgWide = options["org-wide"] === true;
    const watchMode = options.watch === true;
    if (watchMode && !st.isDirectory()) {
      throw new FlamingoError("INVALID_QUERY", "--watch requires an extension directory, not a tarball file.");
    }
    const databaseId = orgWide ? undefined : await requireDatabaseId(ctx);
    const orgId = await ctx.resolveOrgId();
    const endpoint = orgWide
      ? new URL(`/v1/orgs/${encodeURIComponent(orgId)}/extensions`, ctx.serverUrl)
      : new URL(
          `/v1/orgs/${encodeURIComponent(orgId)}/dbs/${encodeURIComponent(databaseId!)}/extensions`,
          ctx.serverUrl,
        );
    const fetchImpl = ctx.fetch ?? globalThis.fetch;

    const pushOnce = async (): Promise<unknown> => {
      let tarball: Uint8Array;
      if (st.isDirectory()) {
        const { entries } = await collectExtensionDirEntries(absPath);
        tarball = await packTarGz(entries);
      } else {
        tarball = new Uint8Array(await readFile(absPath));
      }
      const sha256 = await sha256Hex(tarball);
      const upload = async (bearer: string) =>
        fetchImpl(endpoint.toString(), {
          method: "POST",
          headers: {
            Authorization: `Bearer ${bearer}`,
            "Content-Type": "application/gzip",
            "X-Flamingo-Extension-Sha256": sha256,
          },
          body: tarball as unknown as BodyInit,
        });

      let token = await ctx.resolveToken();
      let res = await upload(token);
      if (res.status === 401 && !ctx.token) {
        token = await ctx.resolveToken({ refresh: true });
        res = await upload(token);
      }
      const textBody = await res.text();
      let payload: unknown;
      try {
        payload = JSON.parse(textBody);
      } catch {
        payload = { raw: textBody };
      }
      if (!res.ok) {
        const errObj = (payload as { error?: { code?: string; message?: string; hint?: string } })?.error;
        throw new FlamingoError(
          (errObj?.code as "INVALID_QUERY") || "INTERNAL_ERROR",
          errObj?.message || `Extension upload failed (HTTP ${res.status}).`,
          { hint: errObj?.hint },
        );
      }
      return payload;
    };

    const first = await pushOnce();
    printJson(ctx.io, first);
    if (!watchMode) return;

    ctx.io.stderr(`Watching ${absPath} for changes (Ctrl+C to stop)…\n`);
    const signals = withProcessSignals(ctx.signal);
    try {
      await new Promise<void>((resolvePromise) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        let running = false;
        let rerun = false;
        const trigger = () => {
          if (timer) clearTimeout(timer);
          timer = setTimeout(async () => {
            if (running) {
              rerun = true;
              return;
            }
            running = true;
            try {
              const updated = await pushOnce();
              printJson(ctx.io, updated);
            } catch (err) {
              ctx.io.stderr(`Push error: ${err instanceof Error ? err.message : String(err)}\n`);
            } finally {
              running = false;
              if (rerun) {
                rerun = false;
                trigger();
              }
            }
          }, 250);
        };
        const watcher = fsWatch(absPath, { recursive: true }, (_ev, filename) => {
          if (filename && (filename.includes("node_modules") || filename.includes("dist-artifact"))) return;
          trigger();
        });
        const stop = () => {
          if (timer) clearTimeout(timer);
          watcher.close();
          resolvePromise();
        };
        if (signals.signal.aborted) stop();
        else signals.signal.addEventListener("abort", stop, { once: true });
      });
    } finally {
      signals.dispose();
    }
  },
};

export const EXTENSIONS_COMMANDS = [extensionsInitCommand, extensionsPackCommand, extensionsPushCommand] as const;
