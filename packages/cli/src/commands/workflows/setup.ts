import { spawn } from "node:child_process";
import { join } from "node:path";
import { FlamingoError, type OrgOverview } from "@flamingo/protocol";
import { login, temporaryLogin } from "../../auth/login.ts";
import { printJson, type CliCommand } from "../../cli-command.ts";
import { PROJECT_CONFIG_FILENAME, updateConfigFile } from "../../config.ts";

const loginCommand: CliCommand = {
  path: ["login"],
  category: "Setup & Context",
  summary: "Sign in with OAuth 2.1 in your browser (or --temporary without a browser)",
  description:
    "Discovers the server's authorization server from its MCP endpoint, registers the CLI as an OAuth client, and has you approve in your browser (authorization code + PKCE). Pass --temporary to provision an instant temporary workspace via Proof-of-Work without a browser and receive a single-use Claim URL for a human to take permanent ownership later.",
  options: {
    connections: { type: "boolean", description: "Also request permission to manage API connections" },
    temporary: {
      type: "boolean",
      description: "Provision an instant temporary workspace without a browser (solves a PoW challenge and prints a Claim URL)",
    },
    "workspace-name": {
      type: "string",
      valueName: "name",
      description: "Initial workspace name when using --temporary (1-80 chars)",
    },
    force: {
      type: "boolean",
      description: "Replace an existing stored sign-in when using --temporary",
    },
  },
  async run(ctx, { options }) {
    if (options.temporary === true) {
      if (options.connections) throw new Error("Connection management requires a permanent user login.");
      const existing = await ctx.store.get(ctx.mcpUrl);
      if ((ctx.token || existing.tokens) && options.force !== true) {
        throw new FlamingoError(
          "INVALID_QUERY",
          `Already signed in to ${ctx.serverUrl}; refusing to overwrite credentials with a temporary workspace.`,
          {
            hint: "Run 'npx @semistrict/flamingo logout' first (or pass --force to replace the stored login with a temporary workspace).",
          },
        );
      }
      const workspaceName = typeof options["workspace-name"] === "string" ? options["workspace-name"].trim() || undefined : undefined;
      const agentName =
        (typeof options.agent === "string" && options.agent.trim()) ||
        ctx.io.env.FLAMINGO_AGENT_NAME?.trim() ||
        "Flamingo CLI";
      const result = await temporaryLogin({
        mcpUrl: ctx.mcpUrl,
        store: ctx.store,
        workspaceName,
        agentName,
        issuer: ctx.io.env.BOUNCER_ISSUER,
        fetch: ctx.fetch,
        signal: ctx.signal,
        onProgress: (msg) => ctx.io.stderr(msg),
      });
      if (ctx.resolvedConfig.server.source === "flag") {
        await updateConfigFile(ctx.resolvedConfig.userConfigPath, { server: ctx.serverUrl });
      }
      ctx.io.stderr(
        [
          `Temporary workspace created on ${ctx.serverUrl} (expires ${result.expiresAt}).`,
          `Claim it permanently in your browser:`,
          "",
          `  ${result.claimUrl}`,
          "",
        ].join("\n"),
      );
      printJson(ctx.io, {
        server: ctx.serverUrl,
        temporary: true,
        claimUrl: result.claimUrl,
        expiresAt: result.expiresAt,
        ...(result.bouncerOrgId ? { bouncerOrgId: result.bouncerOrgId } : {}),
      });
      return;
    }

    await login({
      connections: options.connections === true,
      mcpUrl: ctx.mcpUrl,
      store: ctx.store,
      showAuthorizationUrl: (url) => {
        ctx.io.stderr(`Opening your browser to sign in. If it does not open, visit:\n\n  ${url}\n`);
        ctx.io.openUrl?.(url.toString());
      },
    });
    if (ctx.resolvedConfig.server.source === "flag") {
      await updateConfigFile(ctx.resolvedConfig.userConfigPath, { server: ctx.serverUrl });
      ctx.io.stderr(`Signed in to ${ctx.serverUrl} (saved as default server).`);
    } else {
      ctx.io.stderr(`Signed in to ${ctx.serverUrl}.`);
    }
  },
};

const logoutCommand: CliCommand = {
  path: ["logout"],
  category: "Setup & Context",
  summary: "Forget the stored sign-in for the server",
  async run(ctx) {
    await ctx.store.remove(ctx.mcpUrl);
    ctx.io.stderr(`Signed out of ${ctx.serverUrl}.`);
  },
};

const useCommand: CliCommand = {
  path: ["use"],
  category: "Setup & Context",
  summary: "Save default --server, --db, and --org (user config or .flamingo.json)",
  description:
    "Pass global flags (--server, --db, --org) to save defaults so you do not have to repeat them on every command. Pass an empty string (e.g. --db '') to clear one field, or --clear to reset the config file. Use --local to write .flamingo.json in the current directory.",
  options: {
    local: { type: "boolean", description: `Write ${PROJECT_CONFIG_FILENAME} in the current directory instead of user config` },
    clear: { type: "boolean", description: "Clear all saved defaults in the target config file" },
  },
  async run(ctx, { options }) {
    const targetPath = options.local === true
      ? join(ctx.cwd, PROJECT_CONFIG_FILENAME)
      : ctx.resolvedConfig.userConfigPath;

    if (options.clear === true) {
      const updated = await updateConfigFile(targetPath, { server: null, db: null, org: null });
      printJson(ctx.io, { path: targetPath, config: updated });
      return;
    }

    const patch: { server?: string | null; db?: string | null; org?: string | null } = {};
    if (typeof options.server === "string") patch.server = options.server.trim() || null;
    if (typeof options.db === "string") patch.db = options.db.trim() || null;
    if (typeof options.org === "string") patch.org = options.org.trim() || null;

    if (Object.keys(patch).length === 0) {
      printJson(ctx.io, {
        server: ctx.resolvedConfig.server,
        db: ctx.resolvedConfig.db,
        org: ctx.resolvedConfig.org,
        projectConfigPath: ctx.resolvedConfig.projectConfigPath ?? null,
        userConfigPath: ctx.resolvedConfig.userConfigPath,
      });
      return;
    }

    const updated = await updateConfigFile(targetPath, patch);
    printJson(ctx.io, { path: targetPath, config: updated });
  },
};

const statusCommand: CliCommand = {
  path: ["status"],
  category: "Setup & Context",
  summary: "Show active server, database, config sources, and sign-in status",
  options: {
    offline: { type: "boolean", description: "Skip contacting the server (only show local config and credentials)" },
  },
  async run(ctx, { options }) {
    const stored = await ctx.store.get(ctx.mcpUrl);
    const authMode = ctx.token ? "token" : stored.tokens ? "oauth" : "none";
    const authInfo: Record<string, unknown> = {
      mode: authMode,
      signedIn: authMode !== "none",
      ...(stored.temporary && !ctx.token
        ? {
            temporary: true,
            claimUrl: stored.temporary.claimUrl,
            expiresAt: stored.temporary.expiresAt,
          }
        : {}),
    };
    const summary: Record<string, unknown> = {
      server: ctx.resolvedConfig.server,
      db: ctx.resolvedConfig.db.value ? ctx.resolvedConfig.db : null,
      org: ctx.resolvedConfig.org.value ? ctx.resolvedConfig.org : null,
      auth: authInfo,
      configFiles: {
        project: ctx.resolvedConfig.projectConfigPath ?? null,
        user: ctx.resolvedConfig.userConfigPath,
        credentials: ctx.store.path,
      },
    };

    if (options.offline !== true && authMode !== "none") {
      try {
        const overview = (await (await ctx.connect()).call("org_inspect", { section: "overview" })) as OrgOverview;
        summary.connected = true;
        summary.organization = {
          orgId: overview.orgId,
          ...(overview.temporary === true
            ? {
                temporary: true,
                temporaryExpiresAt: overview.temporaryExpiresAt ?? stored.temporary?.expiresAt ?? null,
              }
            : {}),
          databases: overview.databases.map((d) => ({ id: d.id, name: d.name })),
        };
        if (overview.temporary !== true && stored.temporary && !ctx.token) {
          // The human claimed the temporary workspace on Bouncer: clear stale local temporary metadata.
          await ctx.store.update(ctx.mcpUrl, ({ client, tokens }) => ({ client, tokens }));
          authInfo.temporary = false;
          delete authInfo.claimUrl;
          delete authInfo.expiresAt;
        }
      } catch (err) {
        summary.connected = false;
        summary.connectionError = err instanceof Error ? err.message : String(err);
      }
    }

    printJson(ctx.io, summary);
  },
};

const devCommand: CliCommand = {
  path: ["dev"],
  category: "Setup & Context",
  summary: "Run the local Flamingo server (in a Flamingo checkout)",
  run: () =>
    new Promise<number>((resolve) => {
      const child = spawn("pnpm", ["--filter", "@flamingo/cloudflare", "dev"], { stdio: "inherit" });
      child.on("close", (code) => resolve(code ?? 0));
    }),
};

export const SETUP_COMMANDS = [loginCommand, logoutCommand, useCommand, statusCommand, devCommand] as const;
