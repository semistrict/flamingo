import { findCommand } from "@flamingo/commands";
import {
  FlamingoError,
  INBOX_EVENT_KINDS,
  INBOX_FILTERS,
  InboxNotifySchema,
  MAX_INBOX_BODY_LENGTH,
  MAX_INBOX_HREF_LENGTH,
  MAX_INBOX_QUERY_LIMIT,
  MAX_INBOX_TITLE_LENGTH,
  MAX_INBOX_WATCH_TIMEOUT_MS,
  sanitizeInboxHref,
  type InboxEventKind,
  type InboxFilter,
} from "@flamingo/protocol";
import { printJson, type CliCommand, type CliContext } from "../../cli-command.ts";

const CATEGORY = "Orgs, Databases & Sessions" as const;
const MAX_EVENT_ID_CHARS = 256;
const MAX_DEDUPE_KEY_CHARS = 120;
const MAX_INBOX_WATCH_EVENTS = 100;

function parseBoundedInt(
  raw: string | boolean | undefined,
  flag: string,
  min: number,
  max?: number,
): number | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  const n = /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
  if (!Number.isSafeInteger(n) || n < min || (max !== undefined && n > max)) {
    const range = max !== undefined ? `between ${min} and ${max}` : `>= ${min}`;
    throw new FlamingoError("INVALID_QUERY", `--${flag} must be an integer ${range}.`, {
      details: { [flag]: raw, min, ...(max !== undefined ? { max } : {}) },
      hint: `Pass a whole number ${range}.`,
    });
  }
  return n;
}

function parseInboxFilter(raw: string | boolean | undefined): InboxFilter {
  if (typeof raw !== "string") return "unread";
  const normalized = raw.trim().toLowerCase();
  if ((INBOX_FILTERS as readonly string[]).includes(normalized)) {
    return normalized as InboxFilter;
  }
  throw new FlamingoError("INVALID_QUERY", `Invalid --filter '${raw}'.`, {
    details: { filter: raw, validFilters: [...INBOX_FILTERS] },
    hint: `Choose one of: ${INBOX_FILTERS.join(", ")}.`,
  });
}

function parseInboxKind(raw: string | boolean | undefined): InboxEventKind | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if ((INBOX_EVENT_KINDS as readonly string[]).includes(trimmed)) {
    return trimmed as InboxEventKind;
  }
  throw new FlamingoError("INVALID_QUERY", `Invalid --kind '${raw}'.`, {
    details: { kind: raw, validKinds: [...INBOX_EVENT_KINDS] },
    hint: `Choose one of: ${INBOX_EVENT_KINDS.join(", ")}.`,
  });
}

function parseInboxKindsFlag(raw: string | boolean | undefined): InboxEventKind[] | undefined {
  if (typeof raw !== "string") return undefined;
  const parts = raw.split(",").map((part) => part.trim());
  if (parts.length === 0 || parts.length > 32 || parts.some((part) => part.length === 0)) {
    throw new FlamingoError("INVALID_QUERY", `Invalid --kind '${raw}'.`, {
      details: { kind: raw, validKinds: [...INBOX_EVENT_KINDS] },
      hint: `Choose one or more comma-separated kinds from: ${INBOX_EVENT_KINDS.join(", ")}.`,
    });
  }
  const unique: InboxEventKind[] = [];
  const seen = new Set<InboxEventKind>();
  for (const part of parts) {
    if (!(INBOX_EVENT_KINDS as readonly string[]).includes(part)) {
      throw new FlamingoError("INVALID_QUERY", `Invalid --kind '${part}'.`, {
        details: { kind: part, validKinds: [...INBOX_EVENT_KINDS] },
        hint: `Choose one of: ${INBOX_EVENT_KINDS.join(", ")}.`,
      });
    }
    const kind = part as InboxEventKind;
    if (!seen.has(kind)) {
      seen.add(kind);
      unique.push(kind);
    }
  }
  return unique;
}

function parseEventId(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_EVENT_ID_CHARS) {
    throw new FlamingoError("INVALID_QUERY", `Provide a valid <eventId> (1..${MAX_EVENT_ID_CHARS} characters).`, {
      details: { field: "eventId", value: raw },
    });
  }
  return trimmed;
}

function parseExplicitDatabaseFlag(raw: string | boolean | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new FlamingoError("INVALID_QUERY", "--db must be a non-empty database name or ID.", {
      details: { field: "db", value: raw },
    });
  }
  return trimmed;
}

function rejectBulkScopeFlagForSingleEvent(
  raw: string | boolean | undefined,
  flag: "db" | "kind",
  bulkFlag: "--all" | "--read",
  command: string,
): void {
  if (raw === undefined) return;
  throw new FlamingoError("INVALID_QUERY", `--${flag} can only be used with ${bulkFlag} on '${command}'.`, {
    details: { command, flag },
    hint: `Pass '${bulkFlag}' with '--${flag}', or omit '--${flag}' when targeting a single <eventId>.`,
  });
}

function parseRequiredTitle(raw: string | undefined): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) {
    throw new FlamingoError("INVALID_QUERY", "Provide a non-empty notification <title>.", {
      details: { field: "title" },
    });
  }
  if (trimmed.length > MAX_INBOX_TITLE_LENGTH) {
    throw new FlamingoError("INVALID_QUERY", `Notification title must be at most ${MAX_INBOX_TITLE_LENGTH} characters.`, {
      details: { field: "title", length: trimmed.length, max: MAX_INBOX_TITLE_LENGTH },
    });
  }
  return trimmed;
}

function parseOptionalText(
  raw: string | boolean | undefined,
  field: string,
  maxLength: number,
): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new FlamingoError("INVALID_QUERY", `--${field} must be non-empty text.`, {
      details: { field },
    });
  }
  if (trimmed.length > maxLength) {
    throw new FlamingoError("INVALID_QUERY", `--${field} must be at most ${maxLength} characters.`, {
      details: { field, length: trimmed.length, max: maxLength },
    });
  }
  return trimmed;
}

function parseOptionalRecipientUserId(raw: string | boolean | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  const parsed = InboxNotifySchema.shape.recipientUserId.safeParse(trimmed);
  if (!parsed.success) {
    throw new FlamingoError("INVALID_QUERY", "--to must be a valid non-empty user ID.", {
      details: {
        field: "to",
        issues: parsed.error.issues.map((issue) => ({ path: issue.path.map(String), message: issue.message })),
      },
      hint: "Pass a valid member user ID for --to.",
    });
  }
  return parsed.data;
}

function parseOptionalHref(raw: string | boolean | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_INBOX_HREF_LENGTH || sanitizeInboxHref(trimmed) === null) {
    throw new FlamingoError("INVALID_QUERY", "--href must be a relative path starting with '/' (not '//' or '/\\').", {
      details: { field: "href", value: raw, max: MAX_INBOX_HREF_LENGTH },
      hint: "Pass an in-app path such as '/databases/db_1' or '/inbox'.",
    });
  }
  return trimmed;
}

function printDryRun(ctx: CliContext, command: string, input: Record<string, unknown>): void {
  const spec = findCommand("inbox_manage");
  let validated = input;
  if (spec) {
    const parsed = spec.input.safeParse(input);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`);
      throw new FlamingoError("INVALID_QUERY", `Invalid input for inbox_manage: ${issues.join("; ")}`, {
        details: {
          command: "inbox_manage",
          issues: parsed.error.issues.map((issue) => ({ path: issue.path.map(String), message: issue.message })),
        },
        hint: "Fix the fields in details.issues and retry. Run 'npx @semistrict/flamingo schema inbox_manage' for exact input schema.",
      });
    }
    validated = parsed.data as Record<string, unknown>;
  }
  printJson(ctx.io, {
    command,
    toolName: "inbox_manage",
    dryRun: true,
    validated: true,
    input: validated,
  });
}

const inboxListCommand: CliCommand = {
  path: ["inbox", "list"],
  category: CATEGORY,
  summary: "List personal inbox events in this organization",
  description:
    "Shortcut for inbox_read({ mode: 'list' }). Defaults to unread events; pass --db <id> to filter to one database.",
  options: {
    filter: {
      type: "string",
      valueName: "unread|all|archived",
      description: "Filter events by state ('unread' default, 'all', or 'archived')",
    },
    kind: {
      type: "string",
      valueName: "kind",
      description: "Filter by event kind (e.g. 'pages.publish', 'comment.mention', 'notification')",
    },
    limit: {
      type: "string",
      valueName: "n",
      description: `Maximum number of events to return (1..${MAX_INBOX_QUERY_LIMIT}, default 40)`,
    },
    "before-seq": {
      type: "string",
      valueName: "seq",
      description: "Pagination cursor (return events with seq < beforeSeq)",
    },
  },
  async run(ctx, { options }) {
    const filter = parseInboxFilter(options.filter);
    const kind = parseInboxKind(options.kind);
    const limit = parseBoundedInt(options.limit, "limit", 1, MAX_INBOX_QUERY_LIMIT);
    const beforeSeq = parseBoundedInt(options["before-seq"], "before-seq", 1);
    const dbFlag = parseExplicitDatabaseFlag(options.db);
    const databaseId = dbFlag !== undefined ? await ctx.resolveDatabaseId(dbFlag) : undefined;
    const result = await (await ctx.connect()).call("inbox_read", {
      mode: "list",
      filter,
      ...(databaseId !== undefined ? { databaseId } : {}),
      ...(kind !== undefined ? { kind } : {}),
      ...(beforeSeq !== undefined ? { beforeSeq } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    printJson(ctx.io, result);
  },
};

const inboxMarkReadCommand: CliCommand = {
  path: ["inbox", "mark-read"],
  category: CATEGORY,
  summary: "Mark one inbox event or all unread events as read",
  supportsDryRun: true,
  description:
    "Shortcut for inbox_manage({ action: 'mark_read' }). Pass <eventId> or --all (optionally scoped with --db <id> and/or --kind <kind>); pass --dry-run to preview offline.",
  positionals: [{ name: "eventId", optional: true }],
  options: {
    all: {
      type: "boolean",
      description: "Mark all unread inbox events as read (optionally scoped with --db and/or --kind)",
    },
    kind: {
      type: "string",
      valueName: "kind[,kind...]",
      description: "With --all: limit to one or more comma-separated event kinds (e.g. 'comment.mention,comment.reply')",
    },
  },
  async run(ctx, { positionals: [rawEventId], options }) {
    const markAll = options.all === true;
    if (rawEventId !== undefined && markAll) {
      throw new FlamingoError("INVALID_QUERY", "Pass either <eventId> or --all, not both.", {
        details: { command: "inbox mark-read", eventId: rawEventId, all: true },
        hint: "Use 'flamingo inbox mark-read <eventId>' for one event or 'flamingo inbox mark-read --all' for all unread events.",
      });
    }
    if (rawEventId === undefined && !markAll) {
      throw new FlamingoError("INVALID_QUERY", "Provide an <eventId> or pass --all to mark all unread events as read.", {
        details: { command: "inbox mark-read" },
        hint: "Use 'flamingo inbox mark-read <eventId>' or 'flamingo inbox mark-read --all'.",
      });
    }
    const isDryRun = options["dry-run"] === true;
    const payload:
      | { action: "mark_read"; all: true; databaseId?: string; kinds?: InboxEventKind[] }
      | { action: "mark_read"; eventId: string } = markAll
      ? (() => {
          const dbFlag = parseExplicitDatabaseFlag(options.db);
          const kinds = parseInboxKindsFlag(options.kind);
          return {
            action: "mark_read" as const,
            all: true as const,
            ...(dbFlag !== undefined ? { databaseId: dbFlag } : {}),
            ...(kinds !== undefined ? { kinds } : {}),
          };
        })()
      : (() => {
          rejectBulkScopeFlagForSingleEvent(options.db, "db", "--all", "inbox mark-read");
          rejectBulkScopeFlagForSingleEvent(options.kind, "kind", "--all", "inbox mark-read");
          return { action: "mark_read" as const, eventId: parseEventId(rawEventId)! };
        })();
    if ("all" in payload && payload.databaseId !== undefined && !isDryRun) {
      payload.databaseId = await ctx.resolveDatabaseId(payload.databaseId);
    }
    if (isDryRun) {
      printDryRun(ctx, "inbox mark-read", payload);
      return;
    }
    const result = await (await ctx.connect()).call("inbox_manage", payload);
    printJson(ctx.io, result);
  },
};

const inboxArchiveCommand: CliCommand = {
  path: ["inbox", "archive"],
  category: CATEGORY,
  summary: "Archive one inbox event or all read events",
  supportsDryRun: true,
  description:
    "Shortcut for inbox_manage({ action: 'archive' }). Pass <eventId> or --read (optionally scoped with --db <id> and/or --kind <kind>); pass --dry-run to preview offline.",
  positionals: [{ name: "eventId", optional: true }],
  options: {
    read: {
      type: "boolean",
      description: "Archive all read inbox events (optionally scoped with --db and/or --kind)",
    },
    kind: {
      type: "string",
      valueName: "kind[,kind...]",
      description: "With --read: limit to one or more comma-separated event kinds (e.g. 'comment.mention,comment.reply')",
    },
  },
  async run(ctx, { positionals: [rawEventId], options }) {
    const archiveRead = options.read === true;
    if (rawEventId !== undefined && archiveRead) {
      throw new FlamingoError("INVALID_QUERY", "Pass either <eventId> or --read, not both.", {
        details: { command: "inbox archive", eventId: rawEventId, read: true },
        hint: "Use 'flamingo inbox archive <eventId>' for one event or 'flamingo inbox archive --read' for all read events.",
      });
    }
    if (rawEventId === undefined && !archiveRead) {
      throw new FlamingoError("INVALID_QUERY", "Provide an <eventId> or pass --read to archive all read events.", {
        details: { command: "inbox archive" },
        hint: "Use 'flamingo inbox archive <eventId>' or 'flamingo inbox archive --read'.",
      });
    }
    const isDryRun = options["dry-run"] === true;
    const payload:
      | { action: "archive"; allRead: true; databaseId?: string; kinds?: InboxEventKind[] }
      | { action: "archive"; eventId: string } = archiveRead
      ? (() => {
          const dbFlag = parseExplicitDatabaseFlag(options.db);
          const kinds = parseInboxKindsFlag(options.kind);
          return {
            action: "archive" as const,
            allRead: true as const,
            ...(dbFlag !== undefined ? { databaseId: dbFlag } : {}),
            ...(kinds !== undefined ? { kinds } : {}),
          };
        })()
      : (() => {
          rejectBulkScopeFlagForSingleEvent(options.db, "db", "--read", "inbox archive");
          rejectBulkScopeFlagForSingleEvent(options.kind, "kind", "--read", "inbox archive");
          return { action: "archive" as const, eventId: parseEventId(rawEventId)! };
        })();
    if ("allRead" in payload && payload.databaseId !== undefined && !isDryRun) {
      payload.databaseId = await ctx.resolveDatabaseId(payload.databaseId);
    }
    if (isDryRun) {
      printDryRun(ctx, "inbox archive", payload);
      return;
    }
    const result = await (await ctx.connect()).call("inbox_manage", payload);
    printJson(ctx.io, result);
  },
};

const inboxNotifyCommand: CliCommand = {
  path: ["inbox", "notify"],
  category: CATEGORY,
  summary: "Post an unread notification to your inbox (or another member as admin)",
  supportsDryRun: true,
  description:
    "Shortcut for inbox_manage({ action: 'notify', title, ... }). Pass --db <id> to associate the notification with a database, or --dry-run to preview offline.",
  positionals: [{ name: "title" }],
  options: {
    body: {
      type: "string",
      valueName: "text",
      description: `Optional notification body (at most ${MAX_INBOX_BODY_LENGTH} characters)`,
    },
    href: {
      type: "string",
      valueName: "path",
      description: "Optional relative in-app path starting with '/'",
    },
    to: {
      type: "string",
      valueName: "userId",
      description: "Optional target member user ID (org admins only)",
    },
    "dedupe-key": {
      type: "string",
      valueName: "key",
      description: `Optional coalescing key (at most ${MAX_DEDUPE_KEY_CHARS} characters)`,
    },
  },
  async run(ctx, { positionals: [rawTitle], options }) {
    const title = parseRequiredTitle(rawTitle);
    const body = parseOptionalText(options.body, "body", MAX_INBOX_BODY_LENGTH);
    const href = parseOptionalHref(options.href);
    const recipientUserId = parseOptionalRecipientUserId(options.to);
    const dedupeKey = parseOptionalText(options["dedupe-key"], "dedupe-key", MAX_DEDUPE_KEY_CHARS);
    const dbFlag = parseExplicitDatabaseFlag(options.db);
    const isDryRun = options["dry-run"] === true;
    const databaseId = dbFlag !== undefined
      ? (isDryRun ? dbFlag : await ctx.resolveDatabaseId(dbFlag))
      : undefined;
    const payload = {
      action: "notify" as const,
      title,
      ...(body !== undefined ? { body } : {}),
      ...(databaseId !== undefined ? { databaseId } : {}),
      ...(href !== undefined ? { href } : {}),
      ...(recipientUserId !== undefined ? { recipientUserId } : {}),
      ...(dedupeKey !== undefined ? { dedupeKey } : {}),
    };
    if (isDryRun) {
      printDryRun(ctx, "inbox notify", payload);
      return;
    }
    const result = await (await ctx.connect()).call("inbox_manage", payload);
    printJson(ctx.io, result);
  },
};

const inboxWatchCommand: CliCommand = {
  path: ["inbox", "watch"],
  category: CATEGORY,
  summary: "Long-poll for new inbox events arriving after a sequence number",
  description:
    "Shortcut for inbox_read({ mode: 'watch' }). Pass --db <id> to watch events for one database.",
  options: {
    "after-seq": {
      type: "string",
      valueName: "seq",
      description: "Return events with seq > afterSeq (defaults to latest seq)",
    },
    unread: {
      type: "boolean",
      description: "Only wake on unread events",
    },
    timeout: {
      type: "string",
      valueName: "ms",
      description: `Maximum wait time in milliseconds (0..${MAX_INBOX_WATCH_TIMEOUT_MS}, default 25000)`,
    },
    "max-events": {
      type: "string",
      valueName: "n",
      description: `Maximum number of events to return (1..${MAX_INBOX_WATCH_EVENTS}, default 50)`,
    },
  },
  async run(ctx, { options }) {
    const afterSeq = parseBoundedInt(options["after-seq"], "after-seq", 0);
    const timeoutMs = parseBoundedInt(options.timeout, "timeout", 0, MAX_INBOX_WATCH_TIMEOUT_MS);
    const maxEvents = parseBoundedInt(options["max-events"], "max-events", 1, MAX_INBOX_WATCH_EVENTS);
    const unreadOnly = options.unread === true;
    const dbFlag = parseExplicitDatabaseFlag(options.db);
    const databaseId = dbFlag !== undefined ? await ctx.resolveDatabaseId(dbFlag) : undefined;
    const result = await (await ctx.connect()).call("inbox_read", {
      mode: "watch",
      ...(afterSeq !== undefined ? { afterSeq } : {}),
      ...(databaseId !== undefined ? { databaseId } : {}),
      ...(unreadOnly ? { unreadOnly: true } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(maxEvents !== undefined ? { maxEvents } : {}),
    });
    printJson(ctx.io, result);
  },
};

export const INBOX_COMMANDS: readonly CliCommand[] = [
  inboxListCommand,
  inboxMarkReadCommand,
  inboxArchiveCommand,
  inboxNotifyCommand,
  inboxWatchCommand,
] as const;
