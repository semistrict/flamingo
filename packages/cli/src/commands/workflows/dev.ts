import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { startEmulator, type EmulatorHandle } from "@flamingo/emulator";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { FlamingoError } from "@flamingo/protocol";
import { printJson, type CliCommand } from "../../cli-command.ts";
import { connectFlamingo } from "../../connection.ts";
import { pushPagesDirectory } from "../../pages.ts";
import { syncProject, watchProjectDirectory, type SyncSection } from "../../project.ts";
import { readProjectManifestOnly, runProjectPagesBuild } from "../../project/build.ts";
import { deriveProjectDatabaseName } from "./project.ts";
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

const devCommand: CliCommand = {
  path: ["dev"],
  category: CATEGORY,
  summary: "Run a local SQLite Flamingo emulator with multi-user testing, auto-sync, and optional HMR proxy",
  description:
    "Starts an in-process local Flamingo emulator (exact same Durable Objects, Security Rules, LiveQuery WebSockets, Cap'n Web /rpc, /mcp, and sandboxed /sites/* shell) persisting data in ~/.flamingo/emulator/<project>/. Syncs your compiled site output (pages.dir) and flamingo.rules locally — or proxies a local dev server (--upstream http://localhost:5173) through /sandbox/<token>/* for HMR. When ready, run `npx @semistrict/flamingo sync` to upload the exact same compiled output to production.",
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
    "pages-dir": {
      type: "string",
      valueName: "dir",
      description: "Override pages directory to sync (default: pages.dir in flamingo.jsonc or pages/)",
    },
    "no-build": { type: "boolean", description: "Skip running pages.build from flamingo.jsonc" },
    seed: { type: "boolean", description: "Insert missing records from seed.jsonc / seed.json on startup" },
    prune: { type: "boolean", description: "Delete local pages/APIs removed from disk during sync" },
    "no-lint": { type: "boolean", description: "Override HTML lint errors during local sync" },
    "no-watch": { type: "boolean", description: "Sync once on startup without watching the project directory" },
  },
  async run(ctx, { positionals: [dir], options }) {
    const targetDir = dir ? resolve(ctx.cwd, dir) : ctx.cwd;
    const preflight = await readProjectManifestOnly(targetDir);
    const manifest = preflight?.manifest;

    const port = parsePort(options.port);
    const host = typeof options.host === "string" && options.host.trim() ? options.host.trim() : "127.0.0.1";
    const dataDir = typeof options["data-dir"] === "string" && options["data-dir"].trim()
      ? resolve(ctx.cwd, options["data-dir"].trim())
      : undefined;
    const upstream =
      (typeof options.upstream === "string" && options.upstream.trim() ? options.upstream.trim() : undefined) ??
      manifest?.dev?.upstream;
    const pagesDirOverride =
      typeof options["pages-dir"] === "string" && options["pages-dir"].trim()
        ? resolve(targetDir, options["pages-dir"].trim())
        : undefined;
    const databaseName = manifest?.name || deriveProjectDatabaseName(targetDir);
    const skipBuild = options["no-build"] === true;

    const emulator: EmulatorHandle = await startEmulator({
      projectDir: targetDir,
      databaseName,
      host,
      port,
      dataDir,
      reset: options.reset === true,
      upstream,
      users: manifest?.dev?.users,
      env: ctx.io.env,
    });

    const owner = emulator.asUser("owner");
    const mcpTransport = new StreamableHTTPClientTransport(new URL("/mcp", emulator.url), {
      requestInit: {
        headers: {
          Authorization: `Bearer ${owner.oauthToken}`,
        },
      },
    });
    const connection = await connectFlamingo(mcpTransport, {
      clientName: "flamingo-dev",
      serverUrl: emulator.url,
    });

    const runSyncOnce = async (initial: boolean) => {
      if (!preflight) {
        if (pagesDirOverride && (await isDir(pagesDirOverride))) {
          return await pushPagesDirectory(connection, emulator.databaseId, pagesDirOverride, {
            spa: true,
            prune: options.prune === true,
            ignoreHtmlErrors: options["no-lint"] === true,
          });
        }
        return null;
      }

      const latest = await readProjectManifestOnly(targetDir);
      const activeManifest = latest?.manifest ?? manifest;

      if (!upstream && !skipBuild && activeManifest?.pages?.build) {
        ctx.io.stderr(`Running pages.build: ${activeManifest.pages.build}`);
        await runProjectPagesBuild(targetDir, activeManifest.pages.build, {
          env: ctx.io.env,
          onOutput: (line) => ctx.io.stderr(line),
        });
      }

      // Skip `bindings` in local emulator (bindings emulation is intentionally omitted)
      // and skip `pages` when `--upstream` is proxying directly and pagesDir does not exist.
      const sections: SyncSection[] = ["rules", "apis", "template"];
      if (initial && options.seed === true) sections.push("seed");

      const configuredPagesDir = pagesDirOverride ?? resolve(targetDir, activeManifest?.pages?.dir ?? "pages");
      const hasPagesDir = await isDir(configuredPagesDir);
      if (!pagesDirOverride && (!upstream || hasPagesDir)) {
        sections.push("pages");
      }

      const syncRes = await syncProject(connection, emulator.databaseId, targetDir, {
        prune: options.prune === true,
        seed: initial && options.seed === true,
        noCheckpoint: true,
        ignoreHtmlErrors: options["no-lint"] === true,
        only: sections,
        env: ctx.io.env,
      });

      if (pagesDirOverride && hasPagesDir) {
        const pagesRes = await pushPagesDirectory(connection, emulator.databaseId, pagesDirOverride, {
          spa: activeManifest?.pages?.spa ?? true,
          hideChrome: activeManifest?.pages?.hideChrome,
          theme: activeManifest?.pages?.theme,
          cacheControl: activeManifest?.pages?.cacheControl,
          alwaysAsset: activeManifest?.pages?.alwaysAsset,
          ignore: activeManifest?.pages?.ignore,
          routes: activeManifest?.pages?.routes,
          prune: options.prune === true,
          ignoreHtmlErrors: options["no-lint"] === true || activeManifest?.pages?.lint === false,
        });
        return {
          ...syncRes,
          hasChanges: syncRes.hasChanges || pagesRes.uploaded > 0 || pagesRes.pruned > 0,
          pages: pagesRes,
        };
      }
      return syncRes;
    };

    const { signal, dispose } = withProcessSignals(ctx.signal);

    try {
      const initialSync = await runSyncOnce(true);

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
        databaseId: emulator.databaseId,
        dataDir: emulator.dataDir,
        ...(emulator.upstream ? { upstream: emulator.upstream } : {}),
        users: userSummary,
        cliEnv: {
          FLAMINGO_URL: emulator.url,
          FLAMINGO_ORG_ID: emulator.orgId,
          FLAMINGO_DATABASE_ID: emulator.databaseId,
          FLAMINGO_TOKEN: owner.oauthToken,
        },
        ...(initialSync ? { sync: initialSync } : {}),
      });

      ctx.io.stderr(`\nFlamingo Local Emulator running at ${emulator.url}`);
      ctx.io.stderr(`  Site:      ${emulator.siteUrl}`);
      ctx.io.stderr(`  Git:       ${emulator.gitUrl}`);
      ctx.io.stderr(`  Dashboard: ${emulator.dashboardUrl}`);
      ctx.io.stderr(`  Data dir:  ${emulator.dataDir}`);
      if (emulator.upstream) {
        ctx.io.stderr(`  Upstream:  ${emulator.upstream} (HMR proxied through /sandbox/<token>/*)`);
      }
      ctx.io.stderr("  Users (isolated browser tabs):");
      for (const u of userSummary) {
        const roles = [...u.orgRoles, ...u.dbRoles.map((r) => `db:${r}`)].join(", ");
        ctx.io.stderr(`    @${u.handle} (${roles}): ${u.subdomainSiteUrl}`);
      }
      ctx.io.stderr("Press Ctrl+C to stop.\n");

      if (options["no-watch"] === true || (!preflight && !pagesDirOverride)) {
        await new Promise<void>((resolveWait) => {
          if (signal.aborted) resolveWait();
          else signal.addEventListener("abort", () => resolveWait(), { once: true });
        });
      } else {
        await watchProjectDirectory(
          targetDir,
          async (initial) => {
            if (initial) return; // Initial sync already ran above before printing startup info.
            try {
              const res = await runSyncOnce(false);
              if (res && "hasChanges" in res && res.hasChanges) {
                ctx.io.stderr(`Synced local changes to ${emulator.databaseId}.`);
              }
            } catch (err) {
              ctx.io.stderr(`Local sync error: ${err instanceof Error ? err.message : String(err)}`);
            }
          },
          { signal },
        );
      }
    } finally {
      dispose();
      await connection.close().catch(() => {});
      await emulator.close();
    }
  },
};

export const DEV_COMMANDS = [devCommand] as const;
