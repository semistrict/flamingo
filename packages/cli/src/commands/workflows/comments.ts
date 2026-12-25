import { FlamingoError } from "@flamingo/protocol";
import { confirmDestructiveAction } from "../../agent-context.ts";
import { printJson, requireSiteId, type CliCommand } from "../../cli-command.ts";
import { parseExplicitSiteFlag, printCommandDryRun } from "./shared.ts";

const CATEGORY = "Hosted Sites" as const;
const COMMENT_STATUSES = ["open", "resolved", "all"] as const;
type CommentStatus = (typeof COMMENT_STATUSES)[number];

const MAX_COMMENT_ID_CHARS = 256;
const MAX_COMMENT_ROUTE_CHARS = 2_048;
const MAX_COMMENT_MENTION_CHARS = 128;
const MAX_COMMENT_BODY_CHARS = 10_000;
const MAX_COMMENT_QUOTE_CHARS = 2_000;
const MAX_COMMENT_LIST_LIMIT = 100;

function parseCommentStatus(raw: string | boolean | undefined): CommentStatus | undefined {
  if (typeof raw !== "string") return undefined;
  const normalized = raw.trim().toLowerCase();
  if ((COMMENT_STATUSES as readonly string[]).includes(normalized)) {
    return normalized as CommentStatus;
  }
  throw new FlamingoError("INVALID_QUERY", `Invalid --status '${raw}'.`, {
    details: { status: raw, validStatuses: [...COMMENT_STATUSES] },
    hint: `Choose one of: ${COMMENT_STATUSES.join(", ")}.`,
  });
}

function parseCommentLimit(raw: string | boolean | undefined): number | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  const n = /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
  if (!Number.isInteger(n) || n < 1 || n > MAX_COMMENT_LIST_LIMIT) {
    throw new FlamingoError("INVALID_QUERY", `--limit must be an integer between 1 and ${MAX_COMMENT_LIST_LIMIT}.`, {
      details: { limit: raw, min: 1, max: MAX_COMMENT_LIST_LIMIT },
      hint: `Pass a whole number from 1 to ${MAX_COMMENT_LIST_LIMIT}, e.g. --limit 25.`,
    });
  }
  return n;
}

function requireDocId(raw: string | undefined, field: "threadId" | "replyId"): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) {
    throw new FlamingoError("INVALID_QUERY", `Provide a non-empty <${field}>.`, {
      details: { field },
      hint: `Pass a valid comment ${field === "threadId" ? "thread" : "reply"} document ID from 'flamingo comments list' or 'flamingo comments get'.`,
    });
  }
  if (trimmed.length > MAX_COMMENT_ID_CHARS || trimmed.includes("/") || trimmed === "." || trimmed === "..") {
    throw new FlamingoError("INVALID_QUERY", `${field} must be a document ID without '/'.`, {
      details: { field, value: raw },
    });
  }
  return trimmed;
}

function normalizeRoute(raw: string | undefined): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) {
    throw new FlamingoError("INVALID_QUERY", "Provide a non-empty route path (for example '/' or '/dashboard').", {
      details: { field: "route" },
    });
  }
  const normalized = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  if (
    normalized.length > MAX_COMMENT_ROUTE_CHARS ||
    !/^\/[A-Za-z0-9._~/-]*$/.test(normalized) ||
    normalized.includes("..") ||
    normalized.includes("//")
  ) {
    throw new FlamingoError(
      "INVALID_QUERY",
      "route must be a safe site path like '/' or '/dashboard' (no '..', '//', query string, or fragment).",
      { details: { route: raw } },
    );
  }
  return normalized;
}

function requireBody(raw: string | undefined): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) {
    throw new FlamingoError("INVALID_QUERY", "Provide a non-empty comment body.", {
      details: { field: "body" },
    });
  }
  if (trimmed.length > MAX_COMMENT_BODY_CHARS) {
    throw new FlamingoError("INVALID_QUERY", `Comment body must be at most ${MAX_COMMENT_BODY_CHARS} characters.`, {
      details: { field: "body", length: trimmed.length, max: MAX_COMMENT_BODY_CHARS },
    });
  }
  return trimmed;
}

function parseMention(raw: string | boolean | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_COMMENT_MENTION_CHARS || trimmed.replace(/^@+/, "").length === 0) {
    throw new FlamingoError("INVALID_QUERY", "mention must contain a handle (e.g. 'claude' or '@reviewer').", {
      details: { mention: raw },
    });
  }
  return trimmed;
}

function parseQuote(raw: string | boolean | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new FlamingoError("INVALID_QUERY", "--quote must be non-empty text.", {
      details: { field: "quote" },
    });
  }
  if (trimmed.length > MAX_COMMENT_QUOTE_CHARS) {
    throw new FlamingoError("INVALID_QUERY", `--quote must be at most ${MAX_COMMENT_QUOTE_CHARS} characters.`, {
      details: { field: "quote", length: trimmed.length, max: MAX_COMMENT_QUOTE_CHARS },
    });
  }
  return trimmed;
}

const commentsListCommand: CliCommand = {
  path: ["comments", "list"],
  category: CATEGORY,
  summary: "List comment threads on a site's pages, or on all sites",
  description:
    "Shortcut for comments_manage({ action: 'list' }). Lists open threads on all pages of one site; pass --all-sites for every site you can open, and --mine for the threads you started or replied to. Filter by --status, --route, --mention, or --limit.",
  options: {
    "all-sites": {
      type: "boolean",
      description: "List threads of every site you can open, instead of one site",
    },
    mine: {
      type: "boolean",
      description: "Only threads you, or an agent acting for you, started or replied to",
    },
    status: {
      type: "string",
      valueName: "open|resolved|all",
      description: "Filter threads by status ('open' default, 'resolved', or 'all')",
    },
    route: {
      type: "string",
      valueName: "path",
      description: "Filter threads to a hosted page route (e.g. '/' or '/dashboard')",
    },
    mention: {
      type: "string",
      valueName: "handle",
      description: "Filter threads mentioning a handle (with or without leading '@')",
    },
    limit: {
      type: "string",
      valueName: "n",
      description: `Maximum number of threads to return (1..${MAX_COMMENT_LIST_LIMIT}, default 50)`,
    },
  },
  async run(ctx, { options }) {
    const status = parseCommentStatus(options.status);
    const route = typeof options.route === "string" ? normalizeRoute(options.route) : undefined;
    const mention = parseMention(options.mention);
    const limit = parseCommentLimit(options.limit);
    const allSites = options["all-sites"] === true;
    if (allSites && parseExplicitSiteFlag(options.site) !== undefined) {
      throw new FlamingoError("INVALID_QUERY", "Pass either --site or --all-sites, not both.", {
        details: { site: options.site, allSites: true },
        hint: "Use --all-sites for every site you can open, or --site <name-or-id> for one.",
      });
    }
    const siteId = allSites ? undefined : await requireSiteId(ctx);
    const result = await (await ctx.connect()).call("comments_manage", {
      ...(siteId !== undefined ? { siteId } : {}),
      action: "list",
      ...(options.mine === true ? { mine: true } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(route !== undefined ? { route } : {}),
      ...(mention !== undefined ? { mention } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    printJson(ctx.io, result);
  },
};

const commentsGetCommand: CliCommand = {
  path: ["comments", "get"],
  category: CATEGORY,
  summary: "Fetch a single comment thread with replies and reactions",
  description: "Shortcut for comments_manage({ action: 'get', threadId }).",
  positionals: [{ name: "threadId" }],
  async run(ctx, { positionals: [rawThreadId] }) {
    const threadId = requireDocId(rawThreadId, "threadId");
    const siteId = await requireSiteId(ctx);
    const result = await (await ctx.connect()).call("comments_manage", {
      siteId,
      action: "get",
      threadId,
    });
    printJson(ctx.io, result);
  },
};

const commentsPostCommand: CliCommand = {
  path: ["comments", "post"],
  category: CATEGORY,
  summary: "Post a new comment thread on a hosted site route",
  supportsDryRun: true,
  description:
    "Shortcut for comments_manage({ action: 'create', route, body, quote? }). Pass --dry-run to validate and preview the payload offline.",
  positionals: [{ name: "route" }, { name: "body" }],
  options: {
    quote: {
      type: "string",
      valueName: "text",
      description: "Optional quoted text snippet to attach a text anchor",
    },
  },
  async run(ctx, { positionals: [rawRoute, rawBody], options }) {
    const route = normalizeRoute(rawRoute);
    const body = requireBody(rawBody);
    const quote = parseQuote(options.quote);
    const actionPayload = {
      action: "create" as const,
      route,
      body,
      ...(quote !== undefined ? { quote } : {}),
    };
    if (options["dry-run"] === true) {
      printCommandDryRun(ctx, "comments post", "comments_manage", actionPayload, {
        requiresSiteId: true,
        validateSchema: false,
      });
      return;
    }
    const siteId = await requireSiteId(ctx);
    const result = await (await ctx.connect()).call("comments_manage", {
      siteId,
      ...actionPayload,
    });
    printJson(ctx.io, result);
  },
};

const commentsReplyCommand: CliCommand = {
  path: ["comments", "reply"],
  category: CATEGORY,
  summary: "Reply to an existing comment thread",
  supportsDryRun: true,
  description:
    "Shortcut for comments_manage({ action: 'reply', threadId, body }). Pass --dry-run to validate and preview the payload offline.",
  positionals: [{ name: "threadId" }, { name: "body" }],
  async run(ctx, { positionals: [rawThreadId, rawBody], options }) {
    const threadId = requireDocId(rawThreadId, "threadId");
    const body = requireBody(rawBody);
    const actionPayload = {
      action: "reply" as const,
      threadId,
      body,
    };
    if (options["dry-run"] === true) {
      printCommandDryRun(ctx, "comments reply", "comments_manage", actionPayload, {
        requiresSiteId: true,
        validateSchema: false,
      });
      return;
    }
    const siteId = await requireSiteId(ctx);
    const result = await (await ctx.connect()).call("comments_manage", {
      siteId,
      ...actionPayload,
    });
    printJson(ctx.io, result);
  },
};

const commentsResolveCommand: CliCommand = {
  path: ["comments", "resolve"],
  category: CATEGORY,
  summary: "Mark a comment thread as resolved",
  supportsDryRun: true,
  description:
    "Shortcut for comments_manage({ action: 'resolve', threadId }). Pass --dry-run to validate and preview the payload offline.",
  positionals: [{ name: "threadId" }],
  async run(ctx, { positionals: [rawThreadId], options }) {
    const threadId = requireDocId(rawThreadId, "threadId");
    const actionPayload = {
      action: "resolve" as const,
      threadId,
    };
    if (options["dry-run"] === true) {
      printCommandDryRun(ctx, "comments resolve", "comments_manage", actionPayload, {
        requiresSiteId: true,
        validateSchema: false,
      });
      return;
    }
    const siteId = await requireSiteId(ctx);
    const result = await (await ctx.connect()).call("comments_manage", {
      siteId,
      ...actionPayload,
    });
    printJson(ctx.io, result);
  },
};

const commentsReopenCommand: CliCommand = {
  path: ["comments", "reopen"],
  category: CATEGORY,
  summary: "Reopen a resolved comment thread",
  supportsDryRun: true,
  description:
    "Shortcut for comments_manage({ action: 'reopen', threadId }). Pass --dry-run to validate and preview the payload offline.",
  positionals: [{ name: "threadId" }],
  async run(ctx, { positionals: [rawThreadId], options }) {
    const threadId = requireDocId(rawThreadId, "threadId");
    const actionPayload = {
      action: "reopen" as const,
      threadId,
    };
    if (options["dry-run"] === true) {
      printCommandDryRun(ctx, "comments reopen", "comments_manage", actionPayload, {
        requiresSiteId: true,
        validateSchema: false,
      });
      return;
    }
    const siteId = await requireSiteId(ctx);
    const result = await (await ctx.connect()).call("comments_manage", {
      siteId,
      ...actionPayload,
    });
    printJson(ctx.io, result);
  },
};

const commentsDeleteCommand: CliCommand = {
  path: ["comments", "delete"],
  category: CATEGORY,
  summary: "Delete a comment thread or a single reply",
  supportsDryRun: true,
  description:
    "Shortcut for comments_manage({ action: 'delete', threadId, replyId? }). Requires confirmation (or --force in non-interactive mode); pass --dry-run to preview offline.",
  positionals: [{ name: "threadId" }, { name: "replyId", optional: true }],
  async run(ctx, { positionals: [rawThreadId, rawReplyId], options }) {
    const threadId = requireDocId(rawThreadId, "threadId");
    const replyId = rawReplyId !== undefined ? requireDocId(rawReplyId, "replyId") : undefined;
    const actionPayload = {
      action: "delete" as const,
      threadId,
      ...(replyId !== undefined ? { replyId } : {}),
    };
    if (options["dry-run"] === true) {
      printCommandDryRun(ctx, "comments delete", "comments_manage", actionPayload, {
        requiresSiteId: true,
        validateSchema: false,
      });
      return;
    }
    const siteId = await requireSiteId(ctx);
    const label = replyId ? `comments delete ${threadId} ${replyId}` : `comments delete ${threadId}`;
    const confirmed = await confirmDestructiveAction(ctx, label, {
      force: options.force === true,
      supportsDryRun: true,
    });
    if (!confirmed) return 1;
    const result = await (await ctx.connect()).call("comments_manage", {
      siteId,
      ...actionPayload,
    });
    printJson(ctx.io, result);
  },
};

export const COMMENTS_COMMANDS: readonly CliCommand[] = [
  commentsListCommand,
  commentsGetCommand,
  commentsPostCommand,
  commentsReplyCommand,
  commentsResolveCommand,
  commentsReopenCommand,
  commentsDeleteCommand,
] as const;
