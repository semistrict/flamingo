import { FlamingoError } from "@flamingo/protocol";
import { confirmDestructiveAction } from "../../agent-context.ts";
import { printJson, requireDatabaseId, type CliCommand } from "../../cli-command.ts";
import { printCommandDryRun } from "./shared.ts";

const CATEGORY = "Security Rules & Indexes" as const;

function parsePrincipalId(raw: string | undefined): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) {
    throw new FlamingoError("INVALID_QUERY", "Provide a non-empty <principalId>.", {
      details: { field: "principalId", value: raw },
      hint: "Pass a user, agent, or team principal ID (e.g. 'usr_...', 'agt_...', 'tm_...', or 'team:<slug>').",
    });
  }
  return trimmed;
}

function parseRoles(rawArgs: readonly string[]): string[] {
  if (rawArgs.length === 0) {
    throw new FlamingoError("INVALID_QUERY", "Provide at least one role name.", {
      details: { field: "roles" },
      hint: "Pass a role or comma-separated list (e.g. 'editor' or 'owner,editor'). Use 'flamingo roles revoke <principalId>' to clear roles.",
    });
  }
  const seen = new Set<string>();
  const roles: string[] = [];
  for (const token of rawArgs) {
    for (const segment of token.split(",")) {
      const trimmed = segment.trim();
      if (!trimmed) {
        throw new FlamingoError("INVALID_QUERY", "Role names must be non-empty.", {
          details: { field: "roles", value: [...rawArgs] },
          hint: "Pass non-empty role names (e.g. 'editor' or 'owner,editor') without empty commas. Use 'flamingo roles revoke <principalId>' to clear roles.",
        });
      }
      if (!seen.has(trimmed)) {
        seen.add(trimmed);
        roles.push(trimmed);
      }
    }
  }
  return roles;
}

const rolesListCommand: CliCommand = {
  path: ["roles", "list"],
  category: CATEGORY,
  summary: "List database-scoped roles granted to principals",
  description:
    "Shortcut for roles_manage({ databaseId, action: 'list' }). Lists every principal and its database-scoped roles (request.auth.token.flamingo.roles).",
  async run(ctx) {
    const databaseId = await requireDatabaseId(ctx);
    const result = await (await ctx.connect()).call("roles_manage", {
      databaseId,
      action: "list",
    });
    printJson(ctx.io, result);
  },
};

const rolesSetCommand: CliCommand = {
  path: ["roles", "set"],
  category: CATEGORY,
  summary: "Grant or replace database-scoped roles for a principal",
  supportsDryRun: true,
  description:
    "Shortcut for roles_manage({ databaseId, action: 'set', principalId, roles }). Pass a role name, comma-separated list (e.g. 'owner,editor'), or multiple role arguments. Pass --dry-run to validate and preview offline.",
  positionals: [{ name: "principalId" }, { name: "roles", variadic: true }],
  async run(ctx, { positionals: [rawPrincipalId, ...rawRoles], options }) {
    const principalId = parsePrincipalId(rawPrincipalId);
    const roles = parseRoles(rawRoles);
    const actionPayload = {
      action: "set" as const,
      principalId,
      roles,
    };
    if (options["dry-run"] === true) {
      printCommandDryRun(ctx, "roles set", "roles_manage", actionPayload, { requiresDatabaseId: true });
      return;
    }
    const databaseId = await requireDatabaseId(ctx);
    const result = await (await ctx.connect()).call("roles_manage", {
      databaseId,
      ...actionPayload,
    });
    printJson(ctx.io, result);
  },
};

const rolesRevokeCommand: CliCommand = {
  path: ["roles", "revoke"],
  category: CATEGORY,
  summary: "Revoke all database-scoped roles for a principal",
  supportsDryRun: true,
  description:
    "Shortcut for roles_manage({ databaseId, action: 'set', principalId, roles: [] }). Requires confirmation (or --force in non-interactive mode); pass --dry-run to validate and preview offline.",
  positionals: [{ name: "principalId" }],
  async run(ctx, { positionals: [rawPrincipalId], options }) {
    const principalId = parsePrincipalId(rawPrincipalId);
    const actionPayload = {
      action: "set" as const,
      principalId,
      roles: [] as string[],
    };
    if (options["dry-run"] === true) {
      printCommandDryRun(ctx, "roles revoke", "roles_manage", actionPayload, { requiresDatabaseId: true });
      return;
    }
    const databaseId = await requireDatabaseId(ctx);
    const confirmed = await confirmDestructiveAction(ctx, `roles revoke ${databaseId} ${principalId}`, {
      force: options.force === true,
      supportsDryRun: true,
    });
    if (!confirmed) return 1;
    const result = await (await ctx.connect()).call("roles_manage", {
      databaseId,
      ...actionPayload,
    });
    printJson(ctx.io, result);
  },
};

export const ROLES_COMMANDS: readonly CliCommand[] = [
  rolesListCommand,
  rolesSetCommand,
  rolesRevokeCommand,
] as const;
