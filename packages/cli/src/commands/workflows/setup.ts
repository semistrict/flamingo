import { spawn } from "node:child_process";
import { join } from "node:path";
import { FLAMINGO_COMMANDS, isCommandPermitted, type ScopeRequirement } from "@flamingo/commands";
import { FlamingoError, normalizeScopes, type OrgOverview } from "@flamingo/protocol";
import { resolveAgentName } from "../../agent-context.ts";
import type { ServerCredentials } from "../../auth/credential-store.ts";
import { login, temporaryLogin } from "../../auth/login.ts";
import { printJson, type CliCommand } from "../../cli-command.ts";
import { missingServerUrlError, parseServerUrl, PROJECT_CONFIG_FILENAME, updateConfigFile } from "../../config.ts";
import { commandPath } from "../server-commands.ts";

/** Decode scopes locally (zero network) from stored OAuth tokens or an explicit JWT bearer token. */
export function extractStoredScopes(
  stored: ServerCredentials,
  explicitToken?: string,
): { scopes: string[] | null; source: "oauth" | "jwt" | "opaque" | "none" } {
  if (explicitToken) {
    const parts = explicitToken.split(".");
    if (parts.length === 3) {
      try {
        const payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as {
          scope?: unknown;
          scopes?: unknown;
        };
        if (typeof payload.scope === "string" && payload.scope.trim()) {
          return { scopes: normalizeScopes(payload.scope.trim().split(/\s+/)), source: "jwt" };
        }
        if (Array.isArray(payload.scopes) && payload.scopes.every((s) => typeof s === "string")) {
          return { scopes: normalizeScopes(payload.scopes as string[]), source: "jwt" };
        }
      } catch {
        // Fall through to opaque token.
      }
    }
    return { scopes: null, source: "opaque" };
  }
  if (!stored.tokens) return { scopes: [], source: "none" };
  const rawScope =
    (typeof stored.tokens.scope === "string" && stored.tokens.scope.trim()) ||
    (stored.client && "scope" in stored.client && typeof stored.client.scope === "string"
      ? stored.client.scope.trim()
      : "");
  if (!rawScope) return { scopes: [], source: "oauth" };
  return { scopes: normalizeScopes(rawScope.split(/\s+/)), source: "oauth" };
}

function formatRequirement(req: ScopeRequirement): string {
  return typeof req === "string" ? req : req.join(" | ");
}

function summarizeGroupPermissions(scopes: readonly string[], serverUrl?: string) {
  const byGroup = new Map<
    string,
    { permitted: string[]; blocked: string[]; missingScopes: Set<string>; needsConnections: boolean }
  >();

  for (const cmd of FLAMINGO_COMMANDS) {
    const path = commandPath(cmd.name);
    const group = path[0];
    let entry = byGroup.get(group);
    if (!entry) {
      entry = { permitted: [], blocked: [], missingScopes: new Set(), needsConnections: false };
      byGroup.set(group, entry);
    }
    const label = path.join(" ");
    if (isCommandPermitted({ scopes: [...scopes] }, cmd)) {
      entry.permitted.push(label);
    } else {
      entry.blocked.push(label);
      for (const req of cmd.requiredScopes) {
        const satisfied = typeof req === "string" ? scopes.includes(req) || (req !== "connections:manage" && scopes.includes("*")) : req.some((s) => scopes.includes(s) || (s !== "connections:manage" && scopes.includes("*")));
        if (!satisfied) {
          entry.missingScopes.add(formatRequirement(req));
          if (req === "connections:manage" || (Array.isArray(req) && req.includes("connections:manage"))) {
            entry.needsConnections = true;
          }
        }
      }
    }
  }

  const serverFlag = serverUrl ? ` --server ${serverUrl}` : " --server <url>";
  const permittedGroups: Array<{ group: string; commands: string[] }> = [];
  const requiresRelogin: Array<{
    group: string;
    blockedCommands: string[];
    missingScopes: string[];
    reloginCommand: string;
  }> = [];

  for (const [group, entry] of [...byGroup.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (entry.permitted.length > 0) {
      permittedGroups.push({ group, commands: entry.permitted });
    }
    if (entry.blocked.length > 0) {
      requiresRelogin.push({
        group,
        blockedCommands: entry.blocked,
        missingScopes: [...entry.missingScopes],
        reloginCommand: entry.needsConnections
          ? `npx @semistrict/flamingo login --connections${serverFlag}`
          : `npx @semistrict/flamingo login${serverFlag}`,
      });
    }
  }

  return { permittedGroups, requiresRelogin };
}

function resolveExplicitLoginServer(args: {
  positional?: string;
  flag?: string;
  env?: string;
  configured?: string;
}): { serverUrl: string; mcpUrl: string } {
  const pos = args.positional?.trim() || undefined;
  const flag = args.flag?.trim() || undefined;
  if (pos && flag) {
    throw new FlamingoError("INVALID_QUERY", "Pass the server URL either as a positional argument or with --server, not both.", {
      details: { flag: "server" },
      hint: "Example: npx @semistrict/flamingo login --server https://flamingo.semistrict.com",
    });
  }
  const explicit = pos ?? flag ?? (args.env?.trim() || undefined);
  if (!explicit) {
    const hint = args.configured
      ? `Pass an explicit server URL, for example: npx @semistrict/flamingo login --server ${args.configured}`
      : "Pass an explicit server URL with --server <url> (for example: npx @semistrict/flamingo login --server https://flamingo.semistrict.com), as a positional argument, or via FLAMINGO_URL.";
    throw new FlamingoError(
      "INVALID_QUERY",
      "Missing explicit server URL: 'login' requires --server <url>, a positional server URL, or FLAMINGO_URL.",
      {
        details: { flag: "server" },
        hint,
      },
    );
  }
  const serverUrl = parseServerUrl(explicit);
  return { serverUrl, mcpUrl: new URL("/mcp", serverUrl).toString() };
}

const loginCommand: CliCommand = {
  path: ["login"],
  category: "Setup & Context",
  summary: "Sign in with OAuth 2.1 in your browser (or --temporary / --no-browser) and save the server URL",
  description:
    "Requires an explicit Flamingo server base URL (--server <url>, a positional <server> argument, or FLAMINGO_URL) and saves it to your user config on success. Discovers the server's authorization server from its MCP endpoint, registers the CLI as an OAuth client, and has you approve in your browser (authorization code + PKCE). Pass --no-browser to print the sign-in URL without launching a local browser (ideal over SSH). Pass --temporary to provision an instant temporary workspace via Proof-of-Work without a browser and receive a single-use Claim URL for a human to take permanent ownership later.",
  positionals: [{ name: "server", optional: true }],
  options: {
    connections: { type: "boolean", description: "Also request permission to manage API connections" },
    "no-browser": {
      type: "boolean",
      description: "Print the authorize URL to stderr without launching a local browser (ideal for SSH/remote hosts)",
    },
    temporary: {
      type: "boolean",
      description: "Provision an instant temporary workspace without a browser (solves a PoW challenge and prints a Claim URL)",
    },
    "workspace-name": {
      type: "string",
      valueName: "name",
      description: "Initial workspace name when using --temporary (1-80 chars)",
    },
  },
  async run(ctx, { positionals: [positionalServer], options }) {
    const { serverUrl, mcpUrl } = resolveExplicitLoginServer({
      positional: positionalServer,
      flag: typeof options.server === "string" ? options.server : undefined,
      env: ctx.io.env.FLAMINGO_URL,
      configured: ctx.resolvedConfig.server.value,
    });

    if (options.temporary === true) {
      if (options.connections) throw new Error("Connection management requires a permanent user login.");
      const existing = await ctx.store.get(mcpUrl);
      if ((ctx.token || existing.tokens) && options.force !== true) {
        throw new FlamingoError(
          "INVALID_QUERY",
          `Already signed in to ${serverUrl}; refusing to overwrite credentials with a temporary workspace.`,
          {
            hint: "Run 'npx @semistrict/flamingo logout' first (or pass --force to replace the stored login with a temporary workspace).",
          },
        );
      }
      const workspaceName = typeof options["workspace-name"] === "string" ? options["workspace-name"].trim() || undefined : undefined;
      const agentName =
        resolveAgentName(typeof options.agent === "string" ? options.agent : undefined, ctx.io.env) ??
        "Flamingo CLI";
      const result = await temporaryLogin({
        mcpUrl,
        store: ctx.store,
        workspaceName,
        agentName,
        issuer: ctx.io.env.BOUNCER_ISSUER,
        fetch: ctx.fetch,
        signal: ctx.signal,
        onProgress: (msg) => ctx.io.stderr(msg),
      });
      await updateConfigFile(ctx.resolvedConfig.userConfigPath, { server: serverUrl });
      ctx.io.stderr(
        [
          `Temporary workspace created on ${serverUrl} (expires ${result.expiresAt}; saved as default server).`,
          `Claim it permanently in your browser:`,
          "",
          `  ${result.claimUrl}`,
          "",
        ].join("\n"),
      );
      printJson(ctx.io, {
        server: serverUrl,
        profile: ctx.profile,
        temporary: true,
        claimUrl: result.claimUrl,
        expiresAt: result.expiresAt,
        ...(result.bouncerOrgId ? { bouncerOrgId: result.bouncerOrgId } : {}),
      });
      return;
    }

    const noBrowser = options["no-browser"] === true;
    await login({
      connections: options.connections === true,
      noBrowser,
      mcpUrl,
      store: ctx.store,
      showAuthorizationUrl: (url) => {
        if (noBrowser) {
          ctx.io.stderr(`Open this URL in your browser to sign in:\n\n  ${url}\n`);
        } else {
          ctx.io.stderr(`Opening your browser to sign in. If it does not open, visit:\n\n  ${url}\n`);
          ctx.io.openUrl?.(url.toString());
        }
      },
    });
    await updateConfigFile(ctx.resolvedConfig.userConfigPath, { server: serverUrl });
    const profileNote = ctx.profile !== "default" ? ` (profile '${ctx.profile}')` : "";
    ctx.io.stderr(`Signed in to ${serverUrl}${profileNote} (saved as default server).`);
  },
};

const logoutCommand: CliCommand = {
  path: ["logout"],
  category: "Setup & Context",
  summary: "Forget the stored sign-in for the server",
  async run(ctx) {
    const serverUrl = ctx.requireServerUrl();
    const mcpUrl = ctx.requireMcpUrl();
    await ctx.store.remove(mcpUrl);
    const profileNote = ctx.profile !== "default" ? ` (profile '${ctx.profile}')` : "";
    ctx.io.stderr(`Signed out of ${serverUrl}${profileNote}.`);
  },
};

const authScopesCommand: CliCommand = {
  path: ["auth", "scopes"],
  category: "Setup & Context",
  summary: "Inspect locally stored OAuth scopes and permitted command groups (offline)",
  description:
    "Inspects the stored credential's granted scopes locally without contacting the server, reporting which command groups are permitted and which require re-login (e.g. 'flamingo login --connections --server <url>').",
  async run(ctx) {
    const stored: ServerCredentials = ctx.mcpUrl ? await ctx.store.get(ctx.mcpUrl) : {};
    const authMode = ctx.token ? "token" : stored.tokens ? "oauth" : "none";
    const extracted = extractStoredScopes(stored, ctx.token);

    if (authMode === "none") {
      printJson(ctx.io, {
        server: ctx.serverUrl ?? null,
        profile: ctx.profile,
        signedIn: false,
        mode: "none",
        scopes: [],
        permittedGroups: [],
        requiresRelogin: [],
        hint: ctx.serverUrl
          ? `Run 'npx @semistrict/flamingo login --server ${ctx.serverUrl}' to sign in.`
          : "Run 'npx @semistrict/flamingo login --server <url>' to sign in.",
      });
      return;
    }

    if (extracted.scopes === null) {
      printJson(ctx.io, {
        server: ctx.serverUrl ?? null,
        profile: ctx.profile,
        signedIn: true,
        mode: authMode,
        scopeSource: extracted.source,
        scopes: null,
        hint: "Opaque bearer token supplied via --token / FLAMINGO_TOKEN; scopes cannot be inspected offline.",
      });
      return;
    }

    const { permittedGroups, requiresRelogin } = summarizeGroupPermissions(extracted.scopes, ctx.serverUrl);
    printJson(ctx.io, {
      server: ctx.serverUrl ?? null,
      profile: ctx.profile,
      signedIn: true,
      mode: authMode,
      scopeSource: extracted.source,
      scopes: extracted.scopes,
      permittedGroups,
      requiresRelogin,
    });
  },
};

const useCommand: CliCommand = {
  path: ["use"],
  category: "Setup & Context",
  summary: "Save default --server, --db, --org, and --profile (user config or .flamingo.json)",
  description:
    "Pass global flags (--server, --db, --org, --profile) to save defaults so you do not have to repeat them on every command. Pass an empty string (e.g. --db '') to clear one field, or --clear to reset the config file. Use --local to write .flamingo.json in the current directory.",
  options: {
    local: { type: "boolean", description: `Write ${PROJECT_CONFIG_FILENAME} in the current directory instead of user config` },
    clear: { type: "boolean", description: "Clear all saved defaults in the target config file" },
  },
  async run(ctx, { options }) {
    const targetPath = options.local === true
      ? join(ctx.cwd, PROJECT_CONFIG_FILENAME)
      : ctx.resolvedConfig.userConfigPath;

    if (options.clear === true) {
      const updated = await updateConfigFile(targetPath, { server: null, db: null, org: null, profile: null });
      printJson(ctx.io, { path: targetPath, config: updated });
      return;
    }

    const patch: { server?: string | null; db?: string | null; org?: string | null; profile?: string | null } = {};
    if (typeof options.server === "string") {
      patch.server = options.server.trim() ? parseServerUrl(options.server) : null;
    }
    if (typeof options.db === "string") patch.db = options.db.trim() || null;
    if (typeof options.org === "string") patch.org = options.org.trim() || null;
    if (typeof options.profile === "string") patch.profile = options.profile.trim() || null;

    if (Object.keys(patch).length === 0) {
      printJson(ctx.io, {
        server: ctx.resolvedConfig.server,
        db: ctx.resolvedConfig.db,
        org: ctx.resolvedConfig.org,
        profile: ctx.resolvedConfig.profile,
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
  summary: "Show active server, database, profile, scopes, config sources, and sign-in status",
  options: {
    offline: { type: "boolean", description: "Skip contacting the server (only show local config and credentials)" },
  },
  async run(ctx, { options }) {
    const stored: ServerCredentials = ctx.mcpUrl ? await ctx.store.get(ctx.mcpUrl) : {};
    const authMode = ctx.token ? "token" : stored.tokens ? "oauth" : "none";
    const extracted = extractStoredScopes(stored, ctx.token);
    const authInfo: Record<string, unknown> = {
      mode: authMode,
      signedIn: authMode !== "none",
      profile: ctx.profile,
      scopes: extracted.scopes,
      ...(stored.temporary && !ctx.token
        ? {
            temporary: true,
            claimUrl: stored.temporary.claimUrl,
            expiresAt: stored.temporary.expiresAt,
          }
        : {}),
    };
    const summary: Record<string, unknown> = {
      server: ctx.resolvedConfig.server.value ? ctx.resolvedConfig.server : null,
      db: ctx.resolvedConfig.db.value ? ctx.resolvedConfig.db : null,
      org: ctx.resolvedConfig.org.value ? ctx.resolvedConfig.org : null,
      profile: ctx.resolvedConfig.profile,
      auth: authInfo,
      configFiles: {
        project: ctx.resolvedConfig.projectConfigPath ?? null,
        user: ctx.resolvedConfig.userConfigPath,
        credentials: ctx.store.path,
      },
    };

    if (options.offline !== true && authMode !== "none") {
      if (!ctx.mcpUrl) {
        summary.connected = false;
        summary.connectionError = missingServerUrlError().message;
      } else {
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

export const SETUP_COMMANDS = [
  loginCommand,
  logoutCommand,
  authScopesCommand,
  useCommand,
  statusCommand,
  devCommand,
] as const;
