import { findCommand } from "@flamingo/commands";
import {
  ConnectionNameSchema,
  FlamingoError,
  isValidApiId,
  parseDocumentPath,
} from "@flamingo/protocol";
import { confirmDestructiveAction } from "../../agent-context.ts";
import { printJson, requireDatabaseId, type CliCommand, type CliContext } from "../../cli-command.ts";

const CATEGORY = "Outside APIs & Secrets" as const;
const MAX_SECRET_LABEL_CHARS = 200;
const SECRET_FIELD_PATH_RE = /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+|\[\d+\])*$/;
const FORBIDDEN_FIELD_SEGMENTS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

function parseConnectionName(raw: string | undefined): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  const parsed = ConnectionNameSchema.safeParse(trimmed);
  if (!parsed.success) {
    const reason = parsed.error.issues[0]?.message ?? "must match /^[a-zA-Z0-9_-]{1,64}$/";
    throw new FlamingoError("INVALID_QUERY", `Invalid connection <name> '${raw ?? ""}': ${reason}`, {
      details: {
        field: "name",
        value: raw,
        issues: parsed.error.issues.map((issue) => ({ path: issue.path.map(String), message: issue.message })),
      },
      hint: "Use 1-64 letters, digits, hyphens, or underscores (e.g. 'github'). Run 'npx @semistrict/flamingo connections list' to see available connections.",
    });
  }
  return parsed.data;
}

function parseApiId(raw: string | undefined): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed || !isValidApiId(trimmed)) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Invalid outside API <id> '${raw ?? ""}': must be 1-128 letters, digits, dots, underscores, or hyphens (no '..' or slashes).`,
      {
        details: { field: "id", value: raw },
        hint: "Pass an installed outside API ID (e.g. 'github'). Run 'npx @semistrict/flamingo apis list' to see installed APIs.",
      },
    );
  }
  return trimmed;
}

function parseSecretPath(raw: string | undefined): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) {
    throw new FlamingoError("INVALID_QUERY", "Provide a non-empty document <path> (e.g. 'flamingo:apis/github').", {
      details: { field: "path", value: raw },
      hint: "Pass a document path with an even number of segments, e.g. 'flamingo:apis/github'.",
    });
  }
  return parseDocumentPath(trimmed).documentPath;
}

function parseSecretField(raw: string | undefined): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed || !SECRET_FIELD_PATH_RE.test(trimmed)) {
    throw new FlamingoError("INVALID_QUERY", `Invalid <field> path '${raw ?? ""}' (use e.g. 'auth.clientSecret').`, {
      details: { field: "field", value: raw },
      hint: "Pass a dot-separated field path such as 'auth.clientSecret' or 'auth.headers.Authorization'.",
    });
  }
  const segments = trimmed.split(".").map((seg) => seg.replace(/\[\d+\]/g, ""));
  if (segments.some((seg) => FORBIDDEN_FIELD_SEGMENTS.has(seg))) {
    throw new FlamingoError("INVALID_QUERY", `Invalid <field> path '${raw ?? ""}': forbidden property segment.`, {
      details: { field: "field", value: raw },
      hint: "Pass a valid target field path such as 'auth.clientSecret'.",
    });
  }
  return trimmed;
}

function parseSecretLabel(raw: string | boolean | undefined): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") {
    throw new FlamingoError("INVALID_QUERY", "--label must be a non-empty string.", {
      details: { field: "label" },
    });
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new FlamingoError("INVALID_QUERY", "--label must be a non-empty string.", {
      details: { field: "label", value: raw },
    });
  }
  if (trimmed.length > MAX_SECRET_LABEL_CHARS) {
    throw new FlamingoError("INVALID_QUERY", `--label must be at most ${MAX_SECRET_LABEL_CHARS} characters.`, {
      details: { field: "label", length: trimmed.length, max: MAX_SECRET_LABEL_CHARS },
      hint: `Keep --label at or under ${MAX_SECRET_LABEL_CHARS} characters.`,
    });
  }
  return trimmed;
}

function printApisDryRun(
  ctx: CliContext,
  command: string,
  payload: Record<string, unknown>,
): void {
  const spec = findCommand("apis_manage");
  if (!spec) {
    throw new FlamingoError("INTERNAL_ERROR", "Missing command definition for 'apis_manage'.");
  }
  const previewDb = ctx.defaultDatabaseId?.trim();
  const inputForValidation = {
    databaseId: previewDb || "<databaseId>",
    ...payload,
  };
  const parsed = spec.input.safeParse(inputForValidation);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`);
    throw new FlamingoError("INVALID_QUERY", `Invalid input for apis_manage: ${issues.join("; ")}`, {
      details: {
        command: "apis_manage",
        issues: parsed.error.issues.map((issue) => ({ path: issue.path.map(String), message: issue.message })),
      },
      hint: "Fix the fields in details.issues and retry. Run 'npx @semistrict/flamingo schema apis_manage' for exact input schema.",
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
    toolName: "apis_manage",
    dryRun: true,
    validated: true,
    input: validated,
  });
}

const connectionsListCommand: CliCommand = {
  path: ["connections", "list"],
  category: CATEGORY,
  summary: "List organization API connections, pending requests, grants, and linked accounts",
  description:
    "Shortcut for connections_inspect({ section: 'overview' }). Requires a user login with connections:manage; no --db needed.",
  async run(ctx) {
    const result = await (await ctx.connect()).call("connections_inspect", { section: "overview" });
    printJson(ctx.io, result);
  },
};

const connectionsGetCommand: CliCommand = {
  path: ["connections", "get"],
  category: CATEGORY,
  summary: "Inspect a single organization API connection by name",
  description:
    "Looks up <name> in connections_inspect({ section: 'overview' }) and prints that connection (exits with NOT_FOUND if absent). Requires a user login with connections:manage; no --db needed.",
  positionals: [{ name: "name" }],
  async run(ctx, { positionals: [rawName] }) {
    const name = parseConnectionName(rawName);
    const result = await (await ctx.connect()).call("connections_inspect", { section: "overview" });
    const connections =
      result && typeof result === "object" && Array.isArray((result as { connections?: unknown }).connections)
        ? (result as { connections: unknown[] }).connections
        : [];
    const match = connections.find(
      (entry): entry is Record<string, unknown> =>
        Boolean(entry) && typeof entry === "object" && (entry as { name?: unknown }).name === name,
    );
    if (!match) {
      throw new FlamingoError("NOT_FOUND", `Connection '${name}' was not found.`, {
        details: { name },
        hint: "Run 'npx @semistrict/flamingo connections list' to see available organization connections.",
      });
    }
    printJson(ctx.io, match);
  },
};

const apisListCommand: CliCommand = {
  path: ["apis", "list"],
  category: CATEGORY,
  summary: "List installed outside APIs in flamingo:apis and their connection status",
  description:
    "Shortcut for apis_manage({ action: 'list', databaseId }). Secrets are returned masked as { $secret: true, hint }.",
  async run(ctx) {
    const databaseId = await requireDatabaseId(ctx);
    const result = await (await ctx.connect()).call("apis_manage", {
      action: "list",
      databaseId,
    });
    printJson(ctx.io, result);
  },
};

const apisGetCommand: CliCommand = {
  path: ["apis", "get"],
  category: CATEGORY,
  summary: "Inspect a single installed outside API in flamingo:apis by ID",
  description:
    "Looks up <id> in apis_manage({ action: 'list', databaseId }) and prints that outside API definition and status (exits with NOT_FOUND if absent).",
  positionals: [{ name: "id" }],
  async run(ctx, { positionals: [rawId] }) {
    const id = parseApiId(rawId);
    const databaseId = await requireDatabaseId(ctx);
    const result = await (await ctx.connect()).call("apis_manage", {
      action: "list",
      databaseId,
    });
    const apis =
      result && typeof result === "object" && Array.isArray((result as { apis?: unknown }).apis)
        ? (result as { apis: unknown[] }).apis
        : [];
    const match = apis.find(
      (entry): entry is Record<string, unknown> =>
        Boolean(entry) && typeof entry === "object" && (entry as { id?: unknown }).id === id,
    );
    if (!match) {
      throw new FlamingoError("NOT_FOUND", `Outside API '${id}' was not found in database '${databaseId}'.`, {
        details: { databaseId, id },
        hint: "Run 'npx @semistrict/flamingo apis list' to see installed outside APIs.",
      });
    }
    printJson(ctx.io, match);
  },
};

const apisRemoveCommand: CliCommand = {
  path: ["apis", "remove"],
  category: CATEGORY,
  summary: "Uninstall an outside API from flamingo:apis (deleting its secrets and OAuth connections)",
  supportsDryRun: true,
  description:
    "Shortcut for apis_manage({ action: 'remove', databaseId, id }). Requires confirmation (or --force in non-interactive mode); pass --dry-run to validate and preview offline.",
  positionals: [{ name: "id" }],
  async run(ctx, { positionals: [rawId], options }) {
    const id = parseApiId(rawId);
    const actionPayload = {
      action: "remove" as const,
      id,
    };
    if (options["dry-run"] === true) {
      printApisDryRun(ctx, "apis remove", actionPayload);
      return;
    }
    const databaseId = await requireDatabaseId(ctx);
    const confirmed = await confirmDestructiveAction(ctx, `apis remove ${databaseId} ${id}`, {
      force: options.force === true,
      supportsDryRun: true,
    });
    if (!confirmed) return 1;
    const result = await (await ctx.connect()).call("apis_manage", {
      databaseId,
      ...actionPayload,
    });
    printJson(ctx.io, result);
  },
};

const apisRequestSecretCommand: CliCommand = {
  path: ["apis", "request-secret"],
  category: CATEGORY,
  summary: "Mint a one-time 1-hour link for a database owner to enter a secret field",
  supportsDryRun: true,
  description:
    "Shortcut for apis_manage({ action: 'request_secret', databaseId, path, field, label? }). Never passes the secret value through the CLI or agent. Pass --dry-run to validate and preview offline.",
  positionals: [{ name: "path" }, { name: "field" }],
  options: {
    label: {
      type: "string",
      valueName: "text",
      description: `Optional human-facing prompt label (up to ${MAX_SECRET_LABEL_CHARS} characters)`,
    },
  },
  async run(ctx, { positionals: [rawPath, rawField], options }) {
    const path = parseSecretPath(rawPath);
    const field = parseSecretField(rawField);
    const label = parseSecretLabel(options.label);
    const actionPayload = {
      action: "request_secret" as const,
      path,
      field,
      ...(label !== undefined ? { label } : {}),
    };
    if (options["dry-run"] === true) {
      printApisDryRun(ctx, "apis request-secret", actionPayload);
      return;
    }
    const databaseId = await requireDatabaseId(ctx);
    const result = await (await ctx.connect()).call("apis_manage", {
      databaseId,
      ...actionPayload,
    });
    printJson(ctx.io, result);
  },
};

export const APIS_CONNECTIONS_COMMANDS: readonly CliCommand[] = [
  connectionsListCommand,
  connectionsGetCommand,
  apisListCommand,
  apisGetCommand,
  apisRemoveCommand,
  apisRequestSecretCommand,
] as const;
