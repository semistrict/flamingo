import { spawn } from "node:child_process";
import { join } from "node:path";
import { FLAMINGO_COMMANDS, isCommandPermitted, type ScopeRequirement } from "@flamingo/commands";
import { FlamingoError, normalizeScopes, type OrgOverview } from "@flamingo/protocol";
import type { ServerCredentials } from "../../auth/credential-store.ts";
import { revokeDeviceLogin } from "../../auth/device-login.ts";
import { printJson, type CliCommand } from "../../cli-command.ts";
import { missingServerUrlError, parseServerUrl, PROJECT_CONFIG_FILENAME, updateConfigFile } from "../../config.ts";
import { commandPath } from "../server-commands.ts";
import { loginCommand } from "./login.ts";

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

const logoutCommand: CliCommand = {
  path: ["logout"],
  category: "Setup & Context",
  summary: "Forget the stored sign-in for the server",
  async run(ctx) {
    const serverUrl = ctx.requireServerUrl();
    const mcpUrl = ctx.requireMcpUrl();
    const { deviceLogin, tokens } = await ctx.store.get(mcpUrl);
    await ctx.store.remove(mcpUrl);
    if (deviceLogin && tokens?.refresh_token) {
      await revokeDeviceLogin({ mcpUrl, store: ctx.store, fetch: ctx.fetch }, tokens.refresh_token).catch((err: unknown) => {
        ctx.io.stderr(`The server could not be told, so this sign-in stays valid there until it expires: ${String(err)}`);
      });
    }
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
