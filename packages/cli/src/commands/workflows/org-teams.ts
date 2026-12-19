import { findCommand } from "@flamingo/commands";
import { z } from "zod";
import {
  AuditLogQuerySchema,
  FlamingoError,
  MAX_QUERY_LIMIT,
  TeamIdSchema,
  TeamInputSchema,
  TeamMemberSchema,
  TeamRoleSchema,
  TeamSlugSchema,
  type AuditAction,
  type AuditResourceType,
  type TeamRole,
} from "@flamingo/protocol";
import { confirmDestructiveAction } from "../../agent-context.ts";
import { printJson, type CliCommand, type CliContext } from "../../cli-command.ts";

const CATEGORY = "Orgs, Databases & Sessions" as const;
const MAX_TEAM_NAME_CHARS = 96;
const MAX_TEAM_DESCRIPTION_CHARS = 1024;
const MIN_TEAM_SLUG_CHARS = 2;
const MAX_TEAM_SLUG_CHARS = 48;

const AuditActionSchema = AuditLogQuerySchema.shape.action.unwrap();
const AuditResourceTypeSchema = AuditLogQuerySchema.shape.resourceType.unwrap();
const AuditTimestampSchema = z.iso.datetime({ offset: true });
const TeamNameSchema = TeamInputSchema.shape.name;
const TeamDescriptionSchema = TeamInputSchema.shape.description.unwrap();
const TeamUserIdSchema = TeamMemberSchema.shape.userId;

function parseOptionalNonEmpty(
  raw: string | boolean | undefined,
  flag: string,
  field: string,
): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") {
    throw new FlamingoError("INVALID_QUERY", `--${flag} must be a non-empty string.`, {
      details: { field },
    });
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new FlamingoError("INVALID_QUERY", `--${flag} must be a non-empty string.`, {
      details: { field, value: raw },
    });
  }
  return trimmed;
}

function parseExplicitDatabaseFlag(raw: string | boolean | undefined): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") {
    throw new FlamingoError("INVALID_QUERY", "--db must be a non-empty database name or ID.", {
      details: { field: "db", value: raw },
    });
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new FlamingoError("INVALID_QUERY", "--db must be a non-empty database name or ID.", {
      details: { field: "db", value: raw },
    });
  }
  return trimmed;
}

function parseAuditAction(raw: string | boolean | undefined): AuditAction | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") {
    throw new FlamingoError("INVALID_QUERY", "--action must be a valid audit action string.", {
      details: { field: "action" },
    });
  }
  const trimmed = raw.trim();
  const parsed = AuditActionSchema.safeParse(trimmed);
  if (!parsed.success) {
    const validActions = [...AuditActionSchema.options];
    throw new FlamingoError("INVALID_QUERY", `Invalid --action '${raw}'.`, {
      details: { field: "action", value: raw, validActions },
      hint: `Choose a valid audit action (for example: ${validActions.slice(0, 6).join(", ")}).`,
    });
  }
  return parsed.data;
}

function parseAuditResourceType(raw: string | boolean | undefined): AuditResourceType | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") {
    throw new FlamingoError("INVALID_QUERY", "--resource-type must be a valid audit resource type string.", {
      details: { field: "resourceType" },
    });
  }
  const trimmed = raw.trim();
  const parsed = AuditResourceTypeSchema.safeParse(trimmed);
  if (!parsed.success) {
    const validResourceTypes = [...AuditResourceTypeSchema.options];
    throw new FlamingoError("INVALID_QUERY", `Invalid --resource-type '${raw}'.`, {
      details: { field: "resourceType", value: raw, validResourceTypes },
      hint: `Choose one of: ${validResourceTypes.join(", ")}.`,
    });
  }
  return parsed.data;
}

function parseAuditTimestamp(
  raw: string | boolean | undefined,
  flag: "since" | "until",
): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") {
    throw new FlamingoError("INVALID_QUERY", `--${flag} must be a non-empty string.`, {
      details: { field: flag },
      hint: "Example: --since 2026-12-01T00:00:00Z",
    });
  }
  const trimmed = raw.trim();
  const parsed = AuditTimestampSchema.safeParse(trimmed);
  if (!parsed.success) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Invalid --${flag} timestamp '${raw}': expected an ISO-8601 UTC timestamp.`,
      {
        details: { flag, value: raw },
        hint: "Example: --since 2026-12-01T00:00:00Z",
      },
    );
  }
  return parsed.data;
}

function parseAuditLimit(raw: string | boolean | undefined): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") {
    throw new FlamingoError("INVALID_QUERY", `--limit must be an integer between 1 and ${MAX_QUERY_LIMIT}.`, {
      details: { field: "limit", min: 1, max: MAX_QUERY_LIMIT },
    });
  }
  const trimmed = raw.trim();
  const n = /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
  if (!Number.isInteger(n) || n < 1 || n > MAX_QUERY_LIMIT) {
    throw new FlamingoError("INVALID_QUERY", `--limit must be an integer between 1 and ${MAX_QUERY_LIMIT}.`, {
      details: { field: "limit", limit: raw, min: 1, max: MAX_QUERY_LIMIT },
      hint: `Pass a whole number from 1 to ${MAX_QUERY_LIMIT}, e.g. --limit 25.`,
    });
  }
  return n;
}

function parseTeamId(raw: string | undefined): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  const parsed = TeamIdSchema.safeParse(trimmed);
  if (!parsed.success) {
    const reason = parsed.error.issues[0]?.message ?? "must start with 'tm_'";
    throw new FlamingoError("INVALID_QUERY", `Invalid <teamId> '${raw ?? ""}': ${reason}`, {
      details: {
        field: "teamId",
        value: raw,
        issues: parsed.error.issues.map((issue) => ({ path: issue.path.map(String), message: issue.message })),
      },
      hint: "Pass a team ID starting with 'tm_' (e.g. 'tm_abc123'). Run 'npx @semistrict/flamingo teams list' to discover team IDs.",
    });
  }
  return parsed.data;
}

function parseTeamSlug(raw: string | undefined): string {
  const normalized = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  const parsed = TeamSlugSchema.safeParse(normalized);
  if (!parsed.success) {
    const reason = parsed.error.issues[0]?.message ?? "Invalid team slug.";
    throw new FlamingoError("INVALID_QUERY", `Invalid team <slug> '${raw ?? ""}': ${reason}`, {
      details: {
        field: "slug",
        value: raw,
        issues: parsed.error.issues.map((issue) => ({ path: issue.path.map(String), message: issue.message })),
      },
      hint: `Use ${MIN_TEAM_SLUG_CHARS}-${MAX_TEAM_SLUG_CHARS} lowercase letters, digits, or single hyphens starting and ending with a letter or digit (e.g. 'engineering').`,
    });
  }
  return parsed.data;
}

function parseTeamName(raw: string | undefined): string {
  const value = typeof raw === "string" ? raw : "";
  const parsed = TeamNameSchema.safeParse(value);
  if (!parsed.success) {
    const reason = parsed.error.issues[0]?.message ?? `must be 1..${MAX_TEAM_NAME_CHARS} characters`;
    throw new FlamingoError("INVALID_QUERY", `Invalid team <name>: ${reason}`, {
      details: {
        field: "name",
        value: raw,
        issues: parsed.error.issues.map((issue) => ({ path: issue.path.map(String), message: issue.message })),
      },
      hint: `Provide a non-empty team name between 1 and ${MAX_TEAM_NAME_CHARS} characters.`,
    });
  }
  return parsed.data;
}

function parseTeamDescription(raw: string | boolean | undefined): string | null | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") {
    throw new FlamingoError("INVALID_QUERY", "--description must be a string (or empty string '' to clear).", {
      details: { field: "description" },
    });
  }
  if (raw === "") return null;
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new FlamingoError("INVALID_QUERY", "--description must be non-empty text (or empty string '' to clear).", {
      details: { field: "description", value: raw },
    });
  }
  const parsed = TeamDescriptionSchema.safeParse(trimmed);
  if (!parsed.success) {
    const reason = parsed.error.issues[0]?.message ?? `must be at most ${MAX_TEAM_DESCRIPTION_CHARS} characters`;
    throw new FlamingoError("INVALID_QUERY", `Invalid --description: ${reason}`, {
      details: {
        field: "description",
        length: trimmed.length,
        max: MAX_TEAM_DESCRIPTION_CHARS,
        issues: parsed.error.issues.map((issue) => ({ path: issue.path.map(String), message: issue.message })),
      },
      hint: `Keep --description at or under ${MAX_TEAM_DESCRIPTION_CHARS} characters.`,
    });
  }
  return parsed.data;
}

function parseTeamUserId(raw: string | undefined): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  const parsed = TeamUserIdSchema.safeParse(trimmed);
  if (!parsed.success) {
    const reason = parsed.error.issues[0]?.message ?? "must start with 'usr_'";
    throw new FlamingoError("INVALID_QUERY", `Invalid <userId> '${raw ?? ""}': ${reason}`, {
      details: {
        field: "userId",
        value: raw,
        issues: parsed.error.issues.map((issue) => ({ path: issue.path.map(String), message: issue.message })),
      },
      hint: "Pass an organization member user ID starting with 'usr_' (e.g. 'usr_abc123').",
    });
  }
  return parsed.data;
}

function parseTeamRole(raw: string | boolean | undefined): TeamRole | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") {
    throw new FlamingoError("INVALID_QUERY", "--role must be 'member' or 'lead'.", {
      details: { field: "role", validRoles: [...TeamRoleSchema.options] },
      hint: "Choose one of: member, lead.",
    });
  }
  const normalized = raw.trim().toLowerCase();
  const parsed = TeamRoleSchema.safeParse(normalized);
  if (!parsed.success) {
    throw new FlamingoError("INVALID_QUERY", `Invalid --role '${raw}'.`, {
      details: { field: "role", value: raw, validRoles: [...TeamRoleSchema.options] },
      hint: "Choose one of: member, lead.",
    });
  }
  return parsed.data;
}

function printTeamsDryRun(
  ctx: CliContext,
  command: string,
  payload: Record<string, unknown>,
): void {
  const spec = findCommand("teams_manage");
  if (!spec) {
    throw new FlamingoError("INTERNAL_ERROR", "Missing command definition for 'teams_manage'.");
  }
  const parsed = spec.input.safeParse(payload);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`);
    throw new FlamingoError("INVALID_QUERY", `Invalid input for teams_manage: ${issues.join("; ")}`, {
      details: {
        command: "teams_manage",
        issues: parsed.error.issues.map((issue) => ({ path: issue.path.map(String), message: issue.message })),
      },
      hint: "Fix the fields in details.issues and retry. Run 'npx @semistrict/flamingo schema teams_manage' for exact input schema.",
    });
  }
  printJson(ctx.io, {
    command,
    toolName: "teams_manage",
    dryRun: true,
    validated: true,
    input: parsed.data,
  });
}

const orgInfoCommand: CliCommand = {
  path: ["org", "info"],
  category: CATEGORY,
  summary: "Show organization overview (databases, folders, quotas, agents, and IdPs)",
  description:
    "Shortcut for org_inspect({ section: 'overview' }). Lists accessible databases, shared folders, active quotas, registered agents, and identity providers.",
  async run(ctx) {
    const result = await (await ctx.connect()).call("org_inspect", { section: "overview" });
    printJson(ctx.io, result);
  },
};

const orgUsageCommand: CliCommand = {
  path: ["org", "usage"],
  category: CATEGORY,
  summary: "Show organization operation accounting and remaining quotas",
  description:
    "Shortcut for org_inspect({ section: 'usage' }) (requires billing:read). Pass --db <id> to filter usage to a single database.",
  async run(ctx, { options }) {
    const dbFlag = parseExplicitDatabaseFlag(options.db);
    const databaseId = dbFlag !== undefined ? await ctx.resolveDatabaseId(dbFlag) : undefined;
    const result = await (await ctx.connect()).call("org_inspect", {
      section: "usage",
      ...(databaseId !== undefined ? { databaseId } : {}),
    });
    printJson(ctx.io, result);
  },
};

const orgAuditCommand: CliCommand = {
  path: ["org", "audit"],
  category: CATEGORY,
  summary: "Read the organization's immutable audit log",
  description:
    "Shortcut for org_inspect({ section: 'audit_log', ... }). Filter by --action, --resource-type, --resource-id, --actor-id, --since, --until, --limit, or --cursor.",
  options: {
    action: {
      type: "string",
      valueName: "action",
      description: "Filter by audit action (e.g. 'database.create', 'org.theme.set', 'agent.register')",
    },
    "resource-type": {
      type: "string",
      valueName: "type",
      description: "Filter by resource type (e.g. 'org', 'database', 'folder', 'agent')",
    },
    "resource-id": {
      type: "string",
      valueName: "id",
      description: "Filter by resource ID",
    },
    "actor-id": {
      type: "string",
      valueName: "id",
      description: "Filter by actor ID",
    },
    since: {
      type: "string",
      valueName: "iso",
      description: "Include entries at or after this ISO timestamp",
    },
    until: {
      type: "string",
      valueName: "iso",
      description: "Include entries at or before this ISO timestamp",
    },
    limit: {
      type: "string",
      valueName: `1..${MAX_QUERY_LIMIT}`,
      description: `Maximum number of audit log entries to return (1..${MAX_QUERY_LIMIT}, default 50)`,
    },
    cursor: {
      type: "string",
      valueName: "cursor",
      description: "Pagination cursor from a previous audit query",
    },
  },
  async run(ctx, { options }) {
    const action = parseAuditAction(options.action);
    const resourceType = parseAuditResourceType(options["resource-type"]);
    const resourceId = parseOptionalNonEmpty(options["resource-id"], "resource-id", "resourceId");
    const actorId = parseOptionalNonEmpty(options["actor-id"], "actor-id", "actorId");
    const since = parseAuditTimestamp(options.since, "since");
    const until = parseAuditTimestamp(options.until, "until");
    const limit = parseAuditLimit(options.limit);
    const cursor = parseOptionalNonEmpty(options.cursor, "cursor", "cursor");
    const result = await (await ctx.connect()).call("org_inspect", {
      section: "audit_log",
      ...(action !== undefined ? { action } : {}),
      ...(resourceType !== undefined ? { resourceType } : {}),
      ...(resourceId !== undefined ? { resourceId } : {}),
      ...(actorId !== undefined ? { actorId } : {}),
      ...(since !== undefined ? { since } : {}),
      ...(until !== undefined ? { until } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(cursor !== undefined ? { cursor } : {}),
    });
    printJson(ctx.io, result);
  },
};

const teamsListCommand: CliCommand = {
  path: ["teams", "list"],
  category: CATEGORY,
  summary: "List teams in the current organization",
  description: "Shortcut for org_inspect({ section: 'teams' }).",
  async run(ctx) {
    const result = await (await ctx.connect()).call("org_inspect", { section: "teams" });
    printJson(ctx.io, result);
  },
};

const teamsGetCommand: CliCommand = {
  path: ["teams", "get"],
  category: CATEGORY,
  summary: "Inspect a team's members and database roles",
  description: "Shortcut for org_inspect({ section: 'teams', teamId }).",
  positionals: [{ name: "teamId" }],
  async run(ctx, { positionals: [rawTeamId] }) {
    const teamId = parseTeamId(rawTeamId);
    const result = await (await ctx.connect()).call("org_inspect", {
      section: "teams",
      teamId,
    });
    printJson(ctx.io, result);
  },
};

const teamsCreateCommand: CliCommand = {
  path: ["teams", "create"],
  category: CATEGORY,
  summary: "Create a new organization team",
  supportsDryRun: true,
  description:
    "Shortcut for teams_manage({ action: 'create', slug, name, description? }). Pass --dry-run to validate and preview offline.",
  positionals: [{ name: "slug" }, { name: "name" }],
  options: {
    description: {
      type: "string",
      valueName: "text",
      description: `Optional team description (up to ${MAX_TEAM_DESCRIPTION_CHARS} characters)`,
    },
  },
  async run(ctx, { positionals: [rawSlug, rawName], options }) {
    const slug = parseTeamSlug(rawSlug);
    const name = parseTeamName(rawName);
    const description = parseTeamDescription(options.description);
    const payload = {
      action: "create" as const,
      slug,
      name,
      ...(description !== undefined ? { description } : {}),
    };
    if (options["dry-run"] === true) {
      printTeamsDryRun(ctx, "teams create", payload);
      return;
    }
    const result = await (await ctx.connect()).call("teams_manage", payload);
    printJson(ctx.io, result);
  },
};

const teamsRenameCommand: CliCommand = {
  path: ["teams", "rename"],
  category: CATEGORY,
  summary: "Rename an organization team (and optionally update its description)",
  supportsDryRun: true,
  description:
    "Shortcut for teams_manage({ action: 'update', teamId, name, description? }). Database roles granted to team:<slug> survive renames. Pass --dry-run to validate and preview offline.",
  positionals: [{ name: "teamId" }, { name: "name" }],
  options: {
    description: {
      type: "string",
      valueName: "text",
      description: `Optional updated team description (up to ${MAX_TEAM_DESCRIPTION_CHARS} characters, or '' to clear)`,
    },
  },
  async run(ctx, { positionals: [rawTeamId, rawName], options }) {
    const teamId = parseTeamId(rawTeamId);
    const name = parseTeamName(rawName);
    const description = parseTeamDescription(options.description);
    const payload = {
      action: "update" as const,
      teamId,
      name,
      ...(description !== undefined ? { description } : {}),
    };
    if (options["dry-run"] === true) {
      printTeamsDryRun(ctx, "teams rename", payload);
      return;
    }
    const result = await (await ctx.connect()).call("teams_manage", payload);
    printJson(ctx.io, result);
  },
};

const teamsAddMemberCommand: CliCommand = {
  path: ["teams", "add-member"],
  category: CATEGORY,
  summary: "Add an organization member to a team",
  supportsDryRun: true,
  description:
    "Shortcut for teams_manage({ action: 'add_member', teamId, userId, role? }). Pass --role member|lead (default 'member') or --dry-run to validate and preview offline.",
  positionals: [{ name: "teamId" }, { name: "userId" }],
  options: {
    role: {
      type: "string",
      valueName: "member|lead",
      description: "Team member role ('member' default, or 'lead')",
    },
  },
  async run(ctx, { positionals: [rawTeamId, rawUserId], options }) {
    const teamId = parseTeamId(rawTeamId);
    const userId = parseTeamUserId(rawUserId);
    const role = parseTeamRole(options.role);
    const payload = {
      action: "add_member" as const,
      teamId,
      userId,
      ...(role !== undefined ? { role } : {}),
    };
    if (options["dry-run"] === true) {
      printTeamsDryRun(ctx, "teams add-member", payload);
      return;
    }
    const result = await (await ctx.connect()).call("teams_manage", payload);
    printJson(ctx.io, result);
  },
};

const teamsRemoveMemberCommand: CliCommand = {
  path: ["teams", "remove-member"],
  category: CATEGORY,
  summary: "Remove a member from an organization team",
  supportsDryRun: true,
  description:
    "Shortcut for teams_manage({ action: 'remove_member', teamId, userId }). Requires confirmation (or --force in non-interactive mode); pass --dry-run to validate and preview offline.",
  positionals: [{ name: "teamId" }, { name: "userId" }],
  async run(ctx, { positionals: [rawTeamId, rawUserId], options }) {
    const teamId = parseTeamId(rawTeamId);
    const userId = parseTeamUserId(rawUserId);
    const payload = {
      action: "remove_member" as const,
      teamId,
      userId,
    };
    if (options["dry-run"] === true) {
      printTeamsDryRun(ctx, "teams remove-member", payload);
      return;
    }
    const confirmed = await confirmDestructiveAction(ctx, `teams remove-member ${teamId} ${userId}`, {
      force: options.force === true,
      supportsDryRun: true,
    });
    if (!confirmed) return 1;
    const result = await (await ctx.connect()).call("teams_manage", payload);
    printJson(ctx.io, result);
  },
};

const teamsDeleteCommand: CliCommand = {
  path: ["teams", "delete"],
  category: CATEGORY,
  summary: "Delete an organization team",
  supportsDryRun: true,
  description:
    "Shortcut for teams_manage({ action: 'delete', teamId }). Requires confirmation (or --force in non-interactive mode); pass --dry-run to validate and preview offline.",
  positionals: [{ name: "teamId" }],
  async run(ctx, { positionals: [rawTeamId], options }) {
    const teamId = parseTeamId(rawTeamId);
    const payload = {
      action: "delete" as const,
      teamId,
    };
    if (options["dry-run"] === true) {
      printTeamsDryRun(ctx, "teams delete", payload);
      return;
    }
    const confirmed = await confirmDestructiveAction(ctx, `teams delete ${teamId}`, {
      force: options.force === true,
      supportsDryRun: true,
    });
    if (!confirmed) return 1;
    const result = await (await ctx.connect()).call("teams_manage", payload);
    printJson(ctx.io, result);
  },
};

export const ORG_TEAMS_COMMANDS: readonly CliCommand[] = [
  orgInfoCommand,
  orgUsageCommand,
  orgAuditCommand,
  teamsListCommand,
  teamsGetCommand,
  teamsCreateCommand,
  teamsRenameCommand,
  teamsAddMemberCommand,
  teamsRemoveMemberCommand,
  teamsDeleteCommand,
] as const;
