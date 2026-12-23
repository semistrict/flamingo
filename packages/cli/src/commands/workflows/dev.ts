import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { startEmulator, type EmulatorHandle } from "@flamingo/emulator";
import {
  FlamingoError,
  MAX_BATCH_OPS,
  type BatchOperation,
  type ProjectSeedDocument,
} from "@flamingo/protocol";
import { printJson, type CliCommand } from "../../cli-command.ts";
import { loadProject, loadSeedDocuments } from "../../project/load.ts";
import { readProjectManifestOnly, runProjectSiteBuild } from "../../project/build.ts";
import { deriveProjectSiteName } from "./project.ts";
import { withProcessSignals } from "./shared.ts";

const CATEGORY = "Local Emulator & Dev";

async function isDir(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

function parsePort(raw: string | boolean | undefined): number {
  if (raw === undefined || raw === false) return 8787;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 65535) {
    throw new FlamingoError("INVALID_QUERY", `Invalid --port '${String(raw)}'. Expected an integer 0-65535.`);
  }
  return n;
}

async function seedEmulatorProject(
  emulator: EmulatorHandle,
  projectDir: string,
): Promise<{ created: number; skipped: number; total: number }> {
  const loaded = await loadProject(projectDir);
  if (!loaded.seedPath) {
    throw new FlamingoError(
      "NOT_FOUND",
      `--seed was passed but no seed file (seed.jsonc / seed.json) was found in '${loaded.dir}'.`,
    );
  }
  const docs = await loadSeedDocuments(loaded.seedPath);
  const owner = emulator.asUser("owner");
  const existingByPath = new Set<string>();
  const collectionsWithIds = [...new Set(docs.filter((d) => d.id).map((d) => d.collection))];
  for (const col of collectionsWithIds) {
    let cursor: string | null = null;
    do {
      const res: { records: Array<{ path: string }>; nextCursor: string | null } =
        await owner.mcpCall("records_query", {
          siteId: emulator.siteId,
          collection: col,
          limit: 100,
          ...(cursor ? { cursor } : {}),
        });
      for (const r of res.records) existingByPath.add(r.path);
      cursor = res.nextCursor;
    } while (cursor);
  }
  const docsToCreate: ProjectSeedDocument[] = [];
  let skipped = 0;
  for (const doc of docs) {
    if (doc.id && existingByPath.has(`${doc.collection}/${doc.id}`)) {
      skipped += 1;
    } else {
      docsToCreate.push(doc);
    }
  }
  if (docsToCreate.length > 0) {
    const ops: BatchOperation[] = docsToCreate.map((doc) => ({
      op: "create",
      collection: doc.collection,
      ...(doc.id ? { id: doc.id } : {}),
      data: doc.data,
    }));
    for (let i = 0; i < ops.length; i += MAX_BATCH_OPS) {
      await owner.mcpCall("records_mutate", {
        siteId: emulator.siteId,
        operations: ops.slice(i, i + MAX_BATCH_OPS),
      });
    }
  }
  return { created: docsToCreate.length, skipped, total: docs.length };
}

const devCommand: CliCommand = {
  path: ["dev"],
  category: CATEGORY,
  summary: "Run a local SQLite Flamingo emulator serving your project directory directly with multi-user testing and optional HMR proxy",
  description:
    "Starts an in-process local Flamingo emulator (exact same Durable Objects, Security Rules, LiveQuery WebSockets, Cap'n Web /rpc, /mcp, and sandboxed /sites/* shell) persisting data in ~/.flamingo/emulator/<project>/. Serves static files from site.dir straight from disk (or proxies --upstream http://localhost:5173 for HMR), loads flamingo.rules / flamingo.jsonc / apis/* in-process, and watches only config paths for instant rule/API reloads. It cannot run code or render pages: stored bindings, schedules, code_execute and site_preview need a deployed site. When ready, run `npx @semistrict/flamingo deploy` (or `git push`) to deploy to production.",
  positionals: [{ name: "dir", optional: true }],
  options: {
    port: { type: "string", valueName: "port", description: "Port to listen on (default: 8787; use 0 for any free port)" },
    host: { type: "string", valueName: "host", description: "Bind host (default: 127.0.0.1)" },
    "data-dir": { type: "string", valueName: "dir", description: "Override local persistent state directory" },
    reset: { type: "boolean", description: "Wipe local emulator SQLite & asset data before starting" },
    upstream: {
      type: "string",
      valueName: "url",
      description: "Proxy /sandbox/<token>/* to a local dev server (e.g. http://localhost:5173) for HMR",
    },
    "site-dir": {
      type: "string",
      valueName: "dir",
      description: "Override static site directory served from disk (default: site.dir in flamingo.jsonc or site/)",
    },
    "no-build": { type: "boolean", description: "Skip running site.build from flamingo.jsonc on startup" },
    seed: { type: "boolean", description: "Insert missing records from seed.jsonc / seed.json on startup" },
    "no-watch": { type: "boolean", description: "Load project config once on startup without watching config files" },
  },
  async run(ctx, { positionals: [dir], options }) {
    const targetDir = dir ? resolve(ctx.cwd, dir) : ctx.cwd;
    const preflight = await readProjectManifestOnly(targetDir);
    const manifest = preflight?.manifest;

    const port = parsePort(options.port);
    const host = typeof options.host === "string" && options.host.trim() ? options.host.trim() : "127.0.0.1";
    const dataDir =
      typeof options["data-dir"] === "string" && options["data-dir"].trim()
        ? resolve(ctx.cwd, options["data-dir"].trim())
        : undefined;
    const upstream =
      (typeof options.upstream === "string" && options.upstream.trim() ? options.upstream.trim() : undefined) ??
      manifest?.dev?.upstream;
    const siteDirOverride =
      typeof options["site-dir"] === "string" && options["site-dir"].trim()
        ? resolve(targetDir, options["site-dir"].trim())
        : undefined;
    const siteName = manifest?.name || deriveProjectSiteName(targetDir);
    const skipBuild = options["no-build"] === true;

    if (!upstream && !skipBuild && manifest?.site?.build) {
      ctx.io.stderr(`Running site.build: ${manifest.site.build}`);
      await runProjectSiteBuild(targetDir, manifest.site.build, {
        env: ctx.io.env,
        onOutput: (line) => ctx.io.stderr(line),
      });
    }

    let localSiteDir: string | undefined;
    if (!upstream) {
      const candidate = siteDirOverride ?? resolve(targetDir, manifest?.site?.dir ?? "site");
      if (await isDir(candidate)) {
        localSiteDir = candidate;
      }
    }

    const emulator: EmulatorHandle = await startEmulator({
      projectDir: targetDir,
      siteDir: localSiteDir,
      loadProjectConfig: Boolean(preflight),
      watchConfig: Boolean(preflight) && options["no-watch"] !== true,
      onConfigReload: (event) => {
        if (event.ok) {
          ctx.io.stderr(`Reloaded local config (${event.files.join(", ")}) into ${emulator.siteId}.`);
        } else {
          ctx.io.stderr(`Local config reload error: ${event.error.message}`);
        }
      },
      siteName,
      host,
      port,
      dataDir,
      reset: options.reset === true,
      upstream,
      users: manifest?.dev?.users,
      env: ctx.io.env,
    });

    const owner = emulator.asUser("owner");
    const { signal, dispose } = withProcessSignals(ctx.signal);

    try {
      const seedResult = options.seed === true ? await seedEmulatorProject(emulator, targetDir) : undefined;

      const userSummary = emulator.listUsers().map((u) => {
        const handle = emulator.asUser(u.handle);
        return {
          ...u,
          subdomainSiteUrl: handle.subdomainSiteUrl,
          switchUrl: handle.switchUrl,
          apiKey: handle.apiKey,
          oauthToken: handle.oauthToken,
        };
      });

      printJson(ctx.io, {
        emulator: true,
        url: emulator.url,
        siteUrl: emulator.siteUrl,
        gitUrl: emulator.gitUrl,
        dashboardUrl: emulator.dashboardUrl,
        orgId: emulator.orgId,
        siteId: emulator.siteId,
        dataDir: emulator.dataDir,
        ...(localSiteDir ? { siteDir: localSiteDir } : {}),
        ...(emulator.upstream ? { upstream: emulator.upstream } : {}),
        ...(emulator.skippedConfig.length > 0 ? { skipped: emulator.skippedConfig } : {}),
        users: userSummary,
        cliEnv: {
          FLAMINGO_URL: emulator.url,
          FLAMINGO_ORG_ID: emulator.orgId,
          FLAMINGO_SITE_ID: emulator.siteId,
          FLAMINGO_TOKEN: owner.oauthToken,
        },
        ...(seedResult ? { seed: seedResult } : {}),
      });

      ctx.io.stderr(`\nFlamingo Local Emulator running at ${emulator.url}`);
      ctx.io.stderr(`  Site:      ${emulator.siteUrl}`);
      ctx.io.stderr(`  Git:       ${emulator.gitUrl}`);
      ctx.io.stderr(`  Dashboard: ${emulator.dashboardUrl}`);
      ctx.io.stderr(`  Data dir:  ${emulator.dataDir}`);
      if (localSiteDir) {
        ctx.io.stderr(`  Site dir:  ${localSiteDir} (served directly from disk)`);
      }
      if (emulator.upstream) {
        ctx.io.stderr(`  Upstream:  ${emulator.upstream} (HMR proxied through /sandbox/<token>/*)`);
      }
      if (emulator.skippedConfig.length > 0) {
        ctx.io.stderr(`  Not run:   ${emulator.skippedConfig.join(", ")} (the emulator cannot run code; deploy to use them)`);
      }
      ctx.io.stderr("  Users (isolated browser tabs):");
      for (const u of userSummary) {
        const roles = [...u.orgRoles, ...u.siteRoles.map((r) => `site:${r}`)].join(", ");
        ctx.io.stderr(`    @${u.handle} (${roles}): ${u.subdomainSiteUrl}`);
      }
      ctx.io.stderr("Press Ctrl+C to stop.\n");

      await new Promise<void>((resolveWait) => {
        if (signal.aborted) resolveWait();
        else signal.addEventListener("abort", () => resolveWait(), { once: true });
      });
    } finally {
      dispose();
      await emulator.close();
    }
  },
};

export const DEV_COMMANDS = [devCommand] as const;
