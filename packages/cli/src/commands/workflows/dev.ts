import { resolve } from "node:path";
import { FlamingoError } from "@flamingo/protocol";
import { printJson, type CliCommand } from "../../cli-command.ts";
import { existingProjectDir, seedEmulatorProject, startProjectEmulator } from "../../project/local-emulator.ts";
import { readProjectManifestOnly } from "../../project/build.ts";
import { writeEditorTypes } from "../../project/editor-types.ts";
import { devPreviewCommand } from "./dev-preview.ts";
import { withProcessSignals } from "./shared.ts";

const CATEGORY = "Local Emulator & Dev";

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
  summary: "Run a local SQLite Flamingo emulator serving your project directory directly with multi-user testing and optional HMR proxy",
  description:
    "Starts an in-process local Flamingo emulator (exact same Durable Objects, Security Rules, LiveQuery WebSockets, Cap'n Web /rpc, /mcp, and sandboxed /sites/* shell) persisting data in ~/.flamingo/emulator/<project>/. Serves site.dir straight from disk, building a site in React in memory (or proxies --upstream http://localhost:5173 for HMR, a server that dev.command in flamingo.jsonc can start), and loads flamingo.rules / flamingo.jsonc / apis/* in-process. Saving a file of the site reloads the pages that are open, and saving rules or APIs loads them again. What does not compile is listed here and on the page, with its file and line. `flamingo dev preview` takes a screenshot of a page with the Chrome on this machine. The emulator cannot run code: stored bindings, schedules and code_execute need a deployed site. When the page looks right, run `npx @semistrict/flamingo deploy` (or `git push`) to deploy to production.",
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
      description: "Override static site directory served from disk (default: site.dir in flamingo.jsonc, or site/, or pages/)",
    },
    "no-build": { type: "boolean", description: "Skip running site.build from flamingo.jsonc on startup" },
    seed: { type: "boolean", description: "Insert missing records from seed.jsonc / seed.json on startup" },
    "no-bar": { type: "boolean", description: "Leave out the bar on pages that switches between local users" },
    "no-watch": { type: "boolean", description: "Leave open pages alone when files change, and load the project's rules and APIs only once" },
  },
  async run(ctx, { positionals: [dir], options }) {
    const targetDir = await existingProjectDir(ctx.cwd, dir);
    const port = parsePort(options.port);
    const host = typeof options.host === "string" && options.host.trim() ? options.host.trim() : "127.0.0.1";
    const dataDir =
      typeof options["data-dir"] === "string" && options["data-dir"].trim()
        ? resolve(ctx.cwd, options["data-dir"].trim())
        : undefined;
    const upstream =
      typeof options.upstream === "string" && options.upstream.trim() ? options.upstream.trim() : undefined;
    const siteDirOverride =
      typeof options["site-dir"] === "string" && options["site-dir"].trim()
        ? resolve(targetDir, options["site-dir"].trim())
        : undefined;

    const made = await writeEditorTypes(targetDir, (await readProjectManifestOnly(targetDir))?.manifest);
    for (const path of made) ctx.io.stderr(`Made ${path}, for your editor to know React's types. Commit it.`);

    const { emulator, siteDir: localSiteDir, failed, close } = await startProjectEmulator({
      io: ctx.io,
      projectDir: targetDir,
      siteDir: siteDirOverride,
      build: options["no-build"] !== true,
      watch: options["no-watch"] !== true,
      host,
      port,
      dataDir,
      reset: options.reset === true,
      upstream,
      userBar: options["no-bar"] !== true,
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
      ctx.io.stderr("  Screenshot: npx @semistrict/flamingo dev preview --out page.png (from the project directory)");
      ctx.io.stderr("Press Ctrl+C to stop.\n");

      const stopped = new Promise<void>((resolveWait) => {
        if (signal.aborted) resolveWait();
        else signal.addEventListener("abort", () => resolveWait(), { once: true });
      });
      await Promise.race([stopped, failed]);
    } finally {
      dispose();
      await close();
    }
  },
};

export const DEV_COMMANDS = [devCommand, devPreviewCommand] as const;
