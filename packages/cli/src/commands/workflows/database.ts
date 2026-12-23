import {
  AuditLogQuerySchema,
  DatabaseNameSchema,
  FlamingoError,
  MAX_QUERY_LIMIT,
  MAX_SLUG_LENGTH,
  SlugSchema,
  type AuditAction,
  type AuditResourceType,
} from "@flamingo/protocol";
import { confirmDestructiveAction, isNonInteractive } from "../../agent-context.ts";
import { printJson, requireDatabaseId, type CliCommand } from "../../cli-command.ts";
import { printCommandDryRun } from "./shared.ts";

const CATEGORY = "Orgs, Databases & Sessions" as const;
const MAX_DATABASE_ID_CHARS = 64;
const MAX_CHECKPOINT_LABEL_CHARS = 128;

const AuditActionSchema = AuditLogQuerySchema.shape.action.unwrap();
const AuditResourceTypeSchema = AuditLogQuerySchema.shape.resourceType.unwrap();

function parseDatabaseName(raw: string | undefined, label = "<name>"): string {
  const value = typeof raw === "string" ? raw : "";
  const parsed = DatabaseNameSchema.safeParse(value);
  if (!parsed.success) {
    const reason = parsed.error.issues[0]?.message ?? "must be 1..64 characters";
    throw new FlamingoError("INVALID_QUERY", `Invalid database ${label}: ${reason}`, {
      details: {
        field: "name",
        value: raw,
        issues: parsed.error.issues.map((issue) => ({ path: issue.path.map(String), message: issue.message })),
      },
      hint: "Provide a non-empty database name between 1 and 64 characters.",
    });
  }
  return parsed.data;
}

function parseDatabaseSlug(raw: string | undefined): string {
  const normalized = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  const parsed = SlugSchema.safeParse(normalized);
  if (!parsed.success) {
    const reason = parsed.error.issues[0]?.message ?? "Invalid database slug.";
    throw new FlamingoError("INVALID_QUERY", `Invalid database <slug> '${raw ?? ""}': ${reason}`, {
      details: {
        field: "slug",
        value: raw,
        issues: parsed.error.issues.map((issue) => ({ path: issue.path.map(String), message: issue.message })),
      },
      hint: `Use 1-${MAX_SLUG_LENGTH} lowercase letters, digits, or hyphens starting and ending with a letter or digit (reserved slugs are disallowed).`,
    });
  }
  return parsed.data;
}

function parseOptionalNonEmpty(
  raw: string | boolean | undefined,
  flag: string,
  field: string,
  maxLength?: number,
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
  if (maxLength !== undefined && trimmed.length > maxLength) {
    throw new FlamingoError("INVALID_QUERY", `--${flag} must be at most ${maxLength} characters.`, {
      details: { field, length: trimmed.length, max: maxLength },
    });
  }
  return trimmed;
}

function parseCheckpointLabel(
  rawPositional: string | undefined,
  rawOption: string | boolean | undefined,
): string | undefined {
  if (rawPositional !== undefined && rawOption !== undefined) {
    throw new FlamingoError(
      "INVALID_QUERY",
      "Provide a checkpoint label either as a positional [label] or via --label, not both.",
      {
        details: { positional: rawPositional, option: rawOption },
        hint: "Use either 'flamingo database checkpoint \"<label>\"' or 'flamingo database checkpoint --label \"<label>\"'.",
      },
    );
  }
  const raw = rawPositional !== undefined ? rawPositional : rawOption;
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") {
    throw new FlamingoError("INVALID_QUERY", "--label must be a non-empty string.", {
      details: { field: "label" },
    });
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new FlamingoError("INVALID_QUERY", "Checkpoint label must not be empty.", {
      details: { field: "label", value: raw },
    });
  }
  if (trimmed.length > MAX_CHECKPOINT_LABEL_CHARS) {
    throw new FlamingoError("INVALID_QUERY", `Checkpoint label must be at most ${MAX_CHECKPOINT_LABEL_CHARS} characters.`, {
      details: { field: "label", length: trimmed.length, max: MAX_CHECKPOINT_LABEL_CHARS },
    });
  }
  return trimmed;
}

function parseCheckpointId(raw: string | undefined): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) {
    throw new FlamingoError("INVALID_QUERY", "Provide a non-empty <checkpointId>.", {
      details: { field: "checkpointId" },
      hint: "Pass a checkpoint ID (e.g. 'chk_...') created by 'flamingo database checkpoint'.",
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

const databaseCreateCommand: CliCommand = {
  path: ["database", "create"],
  category: CATEGORY,
  summary: "Create a new isolated database",
  supportsDryRun: true,
  description:
    "Shortcut for database_manage({ action: 'create', name, folderId?, id? }). Pass --dry-run to validate and preview offline.",
  positionals: [{ name: "name" }],
  options: {
    folder: {
      type: "string",
      valueName: "folderId",
      description: "Optional shared organization folder ID to place the database in",
    },
    id: {
      type: "string",
      valueName: "id",
      description: `Optional caller-chosen database ID (1..${MAX_DATABASE_ID_CHARS} chars) for idempotent retries`,
    },
  },
  async run(ctx, { positionals: [rawName], options }) {
    const name = parseDatabaseName(rawName);
    const folderId = parseOptionalNonEmpty(options.folder, "folder", "folderId");
    const id = parseOptionalNonEmpty(options.id, "id", "id", MAX_DATABASE_ID_CHARS);
    const payload = {
      action: "create" as const,
      name,
      ...(folderId !== undefined ? { folderId } : {}),
      ...(id !== undefined ? { id } : {}),
    };
    if (options["dry-run"] === true) {
      printCommandDryRun(ctx, "database create", "database_manage", payload, { requiresDatabaseId: false });
      return;
    }
    const result = await (await ctx.connect()).call("database_manage", payload);
    printJson(ctx.io, result);
  },
};

const databaseRenameCommand: CliCommand = {
  path: ["database", "rename"],
  category: CATEGORY,
  summary: "Rename a database",
  supportsDryRun: true,
  description:
    "Shortcut for database_manage({ action: 'update', databaseId, name }). Pass --dry-run to validate and preview offline.",
  positionals: [{ name: "name" }],
  async run(ctx, { positionals: [rawName], options }) {
    const name = parseDatabaseName(rawName);
    const actionPayload = {
      action: "update" as const,
      name,
    };
    if (options["dry-run"] === true) {
      printCommandDryRun(ctx, "database rename", "database_manage", actionPayload, { requiresDatabaseId: true });
      return;
    }
    const databaseId = await requireDatabaseId(ctx);
    const result = await (await ctx.connect()).call("database_manage", {
      databaseId,
      ...actionPayload,
    });
    printJson(ctx.io, result);
  },
};

const databaseSetSlugCommand: CliCommand = {
  path: ["database", "set-slug"],
  category: CATEGORY,
  summary: "Change a database's URL slug (prior slugs permanently 308-redirect)",
  supportsDryRun: true,
  description:
    "Shortcut for database_manage({ action: 'update', databaseId, slug }). Prior slugs are preserved as permanent 308 redirects. Pass --dry-run to validate and preview offline.",
  positionals: [{ name: "slug" }],
  async run(ctx, { positionals: [rawSlug], options }) {
    const slug = parseDatabaseSlug(rawSlug);
    const actionPayload = {
      action: "update" as const,
      slug,
    };
    if (options["dry-run"] === true) {
      printCommandDryRun(ctx, "database set-slug", "database_manage", actionPayload, { requiresDatabaseId: true });
      return;
    }
    const databaseId = await requireDatabaseId(ctx);
    const result = await (await ctx.connect()).call("database_manage", {
      databaseId,
      ...actionPayload,
    });
    printJson(ctx.io, result);
  },
};

const databaseCheckpointCommand: CliCommand = {
  path: ["database", "checkpoint"],
  category: CATEGORY,
  summary: "Save a restore checkpoint before risky writes or rule changes",
  supportsDryRun: true,
  description:
    "Shortcut for database_manage({ action: 'checkpoint', databaseId, label? }). Provide an optional label positionally or with --label. Pass --dry-run to validate and preview offline.",
  positionals: [{ name: "label", optional: true }],
  options: {
    label: {
      type: "string",
      valueName: "text",
      description: `Optional human-readable label (up to ${MAX_CHECKPOINT_LABEL_CHARS} chars)`,
    },
  },
  async run(ctx, { positionals: [rawLabel], options }) {
    const label = parseCheckpointLabel(rawLabel, options.label);
    const actionPayload = {
      action: "checkpoint" as const,
      ...(label !== undefined ? { label } : {}),
    };
    if (options["dry-run"] === true) {
      printCommandDryRun(ctx, "database checkpoint", "database_manage", actionPayload, { requiresDatabaseId: true });
      return;
    }
    const databaseId = await requireDatabaseId(ctx);
    const result = await (await ctx.connect()).call("database_manage", {
      databaseId,
      ...actionPayload,
    });
    printJson(ctx.io, result);
  },
};

const databaseRollbackCommand: CliCommand = {
  path: ["database", "rollback"],
  category: CATEGORY,
  summary: "Restore a database to a previous checkpoint",
  supportsDryRun: true,
  description:
    "Shortcut for database_manage({ action: 'rollback', databaseId, checkpointId }). Requires confirmation (or --force in non-interactive mode); pass --dry-run to validate and preview offline.",
  positionals: [{ name: "checkpointId" }],
  async run(ctx, { positionals: [rawCheckpointId], options }) {
    const checkpointId = parseCheckpointId(rawCheckpointId);
    const actionPayload = {
      action: "rollback" as const,
      checkpointId,
    };
    if (options["dry-run"] === true) {
      printCommandDryRun(ctx, "database rollback", "database_manage", actionPayload, { requiresDatabaseId: true });
      return;
    }
    const databaseId = await requireDatabaseId(ctx);
    const confirmed = await confirmDestructiveAction(ctx, `database rollback ${databaseId} ${checkpointId}`, {
      force: options.force === true,
      supportsDryRun: true,
    });
    if (!confirmed) return 1;
    const result = await (await ctx.connect()).call("database_manage", {
      databaseId,
      ...actionPayload,
    });
    printJson(ctx.io, result);
  },
};

const databaseAuditCommand: CliCommand = {
  path: ["database", "audit"],
  category: CATEGORY,
  summary: "Read a database's control-plane audit log",
  description:
    "Shortcut for database_inspect({ databaseId, section: 'audit_log', ... }). Filter by --action, --resource-type, --resource-id, --actor-id, --since, --until, --limit, or --cursor.",
  options: {
    action: {
      type: "string",
      valueName: "action",
      description: "Filter by audit action (e.g. 'rules.apply', 'checkpoint.create')",
    },
    "resource-type": {
      type: "string",
      valueName: "type",
      description: "Filter by resource type (e.g. 'database', 'rules', 'checkpoint', 'page')",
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
    const since = parseOptionalNonEmpty(options.since, "since", "since");
    const until = parseOptionalNonEmpty(options.until, "until", "until");
    const limit = parseAuditLimit(options.limit);
    const cursor = parseOptionalNonEmpty(options.cursor, "cursor", "cursor");
    const databaseId = await requireDatabaseId(ctx);
    const result = await (await ctx.connect()).call("database_inspect", {
      databaseId,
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

const databaseDeleteCommand: CliCommand = {
  path: ["database", "delete"],
  category: CATEGORY,
  summary: "Permanently delete a database and schedule deletion of its files",
  supportsDryRun: true,
  description:
    "Shortcut for database_manage({ action: 'delete', databaseId, confirmDatabaseId }). Requires confirmation (or --force --confirm <databaseId> in non-interactive mode); pass --dry-run to validate and preview offline.",
  options: {
    confirm: {
      type: "string",
      valueName: "databaseId",
      description:
        "Confirm permanent deletion by repeating the exact target database ID (required with --force or non-interactively)",
    },
  },
  async run(ctx, { options }) {
    const confirmValue = typeof options.confirm === "string" ? options.confirm.trim() : undefined;
    if (options["dry-run"] === true) {
      const previewDb = ctx.defaultDatabaseId?.trim();
      if (confirmValue !== undefined && previewDb && confirmValue !== previewDb) {
        throw new FlamingoError(
          "INVALID_QUERY",
          `--confirm '${confirmValue}' does not match target database '${previewDb}'.`,
          {
            details: { databaseId: previewDb, confirm: confirmValue },
            hint: `Re-run with --confirm ${previewDb} to confirm permanent deletion.`,
          },
        );
      }
      printCommandDryRun(
        ctx,
        "database delete",
        "database_manage",
        { action: "delete" },
        {
          requiresDatabaseId: true,
          includeConfirmDatabaseId: true,
          confirmDatabaseId: confirmValue || undefined,
        },
      );
      return;
    }
    const databaseId = await requireDatabaseId(ctx);
    if (confirmValue !== undefined && confirmValue !== databaseId) {
      throw new FlamingoError(
        "INVALID_QUERY",
        `--confirm '${confirmValue}' does not match target database '${databaseId}'.`,
        {
          details: { databaseId, confirm: confirmValue },
          hint: `Re-run with --confirm ${databaseId} to confirm permanent deletion.`,
        },
      );
    }
    const force = options.force === true;
    if (force && confirmValue !== databaseId) {
      throw new FlamingoError(
        "INVALID_QUERY",
        "Deleting a database with --force also requires --confirm <databaseId>.",
        {
          details: { databaseId },
          hint: `Re-run with --force --confirm ${databaseId} to permanently delete this database.`,
        },
      );
    }
    if (confirmValue !== databaseId || (!force && isNonInteractive(ctx.io))) {
      const confirmed = await confirmDestructiveAction(ctx, `database delete ${databaseId}`, {
        force,
        supportsDryRun: true,
      });
      if (!confirmed) return 1;
    }
    const result = await (await ctx.connect()).call("database_manage", {
      action: "delete",
      databaseId,
      confirmDatabaseId: databaseId,
    });
    printJson(ctx.io, result);
  },
};

export const DATABASE_COMMANDS: readonly CliCommand[] = [
  databaseCreateCommand,
  databaseRenameCommand,
  databaseSetSlugCommand,
  databaseCheckpointCommand,
  databaseRollbackCommand,
  databaseAuditCommand,
  databaseDeleteCommand,
] as const;
