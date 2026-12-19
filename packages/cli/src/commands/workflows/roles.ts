import { findCommand } from "@flamingo/commands";
import { FlamingoError } from "@flamingo/protocol";
import { confirmDestructiveAction } from "../../agent-context.ts";
import { printJson, requireDatabaseId, type CliCommand, type CliContext } from "../../cli-command.ts";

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

function printRolesDryRun(
  ctx: CliContext,
  command: string,
  payload: { action: "set_roles"; principalId: string; roles: string[] },
): void {
  const spec = findCommand("rules_manage");
  if (!spec) {
    throw new FlamingoError("INTERNAL_ERROR", "Missing command definition for 'rules_manage'.");
  }
  const previewDb = ctx.defaultDatabaseId?.trim();
  const inputForValidation = {
    databaseId: previewDb || "<databaseId>",
    ...payload,
  };
  const parsed = spec.input.safeParse(inputForValidation);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`);
    throw new FlamingoError("INVALID_QUERY", `Invalid input for rules_manage: ${issues.join("; ")}`, {
      details: {
        command: "rules_manage",
        issues: parsed.error.issues.map((issue) => ({ path: issue.path.map(String), message: issue.message })),
      },
      hint: "Fix the fields in details.issues and retry. Run 'npx @semistrict/flamingo schema rules_manage' for exact input schema.",
    });
  }
  const data = parsed.data as Record<string, unknown>;
  let validated: Record<string, unknown>;
  if (!previewDb) {
    const { databaseId: _placeholder, ...rest } = data;
    validated = rest;
  } else {
    validated = data;
  }
  printJson(ctx.io, {
    command,
    toolName: "rules_manage",
    dryRun: true,
    validated: true,
    input: validated,
  });
}

const rolesListCommand: CliCommand = {
  path: ["roles", "list"],
  category: CATEGORY,
  summary: "List database-scoped roles granted to principals",
  description:
    "Shortcut for rules_inspect({ databaseId, action: 'roles' }). Lists every principal and its database-scoped roles (request.auth.token.flamingo.roles).",
  async run(ctx) {
    const databaseId = await requireDatabaseId(ctx);
    const result = await (await ctx.connect()).call("rules_inspect", {
      databaseId,
      action: "roles",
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
    "Shortcut for rules_manage({ databaseId, action: 'set_roles', principalId, roles }). Pass a role name, comma-separated list (e.g. 'owner,editor'), or multiple role arguments. Pass --dry-run to validate and preview offline.",
  positionals: [{ name: "principalId" }, { name: "roles", variadic: true }],
  async run(ctx, { positionals: [rawPrincipalId, ...rawRoles], options }) {
    const principalId = parsePrincipalId(rawPrincipalId);
    const roles = parseRoles(rawRoles);
    const actionPayload = {
      action: "set_roles" as const,
      principalId,
      roles,
    };
    if (options["dry-run"] === true) {
      printRolesDryRun(ctx, "roles set", actionPayload);
      return;
    }
    const databaseId = await requireDatabaseId(ctx);
    const result = await (await ctx.connect()).call("rules_manage", {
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
    "Shortcut for rules_manage({ databaseId, action: 'set_roles', principalId, roles: [] }). Requires confirmation (or --force in non-interactive mode); pass --dry-run to validate and preview offline.",
  positionals: [{ name: "principalId" }],
  async run(ctx, { positionals: [rawPrincipalId], options }) {
    const principalId = parsePrincipalId(rawPrincipalId);
    const actionPayload = {
      action: "set_roles" as const,
      principalId,
      roles: [] as string[],
    };
    if (options["dry-run"] === true) {
      printRolesDryRun(ctx, "roles revoke", actionPayload);
      return;
    }
    const databaseId = await requireDatabaseId(ctx);
    const confirmed = await confirmDestructiveAction(ctx, `roles revoke ${databaseId} ${principalId}`, {
      force: options.force === true,
      supportsDryRun: true,
    });
    if (!confirmed) return 1;
    const result = await (await ctx.connect()).call("rules_manage", {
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
