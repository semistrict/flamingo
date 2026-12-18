import { z } from "zod";
import {
  InboxEventKindSchema,
  InboxFilterSchema,
  InboxNotifySchema,
  MAX_INBOX_QUERY_LIMIT,
  MAX_INBOX_WATCH_TIMEOUT_MS,
  OrgThemeInputSchema,
} from "@flamingo/protocol";
import { assertScopes, defineCommand } from "../command.ts";
import { READ_ONLY, AuditFilterShape, peekStringField } from "./shared.ts";

export const ORG_INBOX_COMMANDS = [
  defineCommand({
    name: "org_inspect",
    title: "Inspect Organization",
    description: [
      "Read organization-level information (choose `section`, default `'overview'`):",
      "`connections` — open the signed-in organization connection manager to register service keys or OAuth apps, manage maintainers and approve database requests;",
      "`overview` — compact summary of accessible databases, shared folders, active quotas, registered agents, and IdPs (call this first to discover database/folder IDs);",
      "`workspace` — the signed-in user's starred databases, recently opened databases, recently edited databases, and unread inbox count;",
      "`theme` — resolved `:root` CSS variables, appearance, fonts, stylesheets, org design guidelines, and hosted-page layout rules (call before authoring `flamingo:pages`);",
      "`templates` — org and featured public templates you can pass to `database_manage({ action: 'create', template })`;",
      "`audit_log` — immutable organization audit log (newest first, supports `action`, `resourceType`, `resourceId`, `actorId`, `since`, `until`, `limit`, `cursor`);",
      "`usage` — operation accounting (`op.read`/`write`/`delete`, `rt.event`, `asset`, `mcp`) and remaining org quotas (optional `databaseId`; requires `billing:read`).",
    ].join(" "),
    requiredScopes: [["org:read", "billing:read"]],
    authorize: async (_backend, auth, rawInput) => {
      const section = peekStringField(rawInput, "section") ?? "overview";
      if (section === "usage") {
        assertScopes(auth, "org_inspect", ["billing:read"]);
      } else if (
        section === "connections" ||
        section === "overview" ||
        section === "workspace" ||
        section === "theme" ||
        section === "templates" ||
        section === "audit_log"
      ) {
        assertScopes(auth, "org_inspect", ["org:read"]);
      }
    },
    input: z.object({
      section: z
        .enum(["overview", "workspace", "connections", "theme", "templates", "audit_log", "usage"])
        .default("overview")
        .describe("Which organization section to read (default 'overview')."),
      databaseId: z.string().min(1).optional().describe("Optional database filter when section='usage'."),
      ...AuditFilterShape,
    }),
    annotations: READ_ONLY,
    run: (backend, auth, input): Promise<unknown> => {
      switch (input.section) {
        case "connections":
          return backend.orgConnections(auth);
        case "overview":
          return backend.orgOverview(auth);
        case "workspace":
          return backend.orgWorkspace(auth);
        case "theme":
          return backend.orgThemeGet(auth);
        case "templates":
          return backend.templatesList(auth);
        case "audit_log":
          return backend.orgAuditLog(auth, {
            ...(input.action !== undefined ? { action: input.action } : {}),
            ...(input.resourceType !== undefined ? { resourceType: input.resourceType } : {}),
            ...(input.resourceId !== undefined ? { resourceId: input.resourceId } : {}),
            ...(input.actorId !== undefined ? { actorId: input.actorId } : {}),
            ...(input.since !== undefined ? { since: input.since } : {}),
            ...(input.until !== undefined ? { until: input.until } : {}),
            limit: input.limit ?? 50,
            ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
          });
        case "usage":
          return backend.usageReport(auth, input.databaseId ? { databaseId: input.databaseId } : {});
      }
    },
  }),

  defineCommand({
    name: "org_manage",
    title: "Manage Organization Settings",
    description: [
      "Update organization-level settings (requires organization `admin` role and `org:manage` scope):",
      "`action: 'set_theme'` — set hosted-page styling (`theme`: appearance, `:root` overrides, fonts, stylesheets, customCss, guidelines) or pass `theme: null` to reset to Flamingo defaults.",
    ].join(" "),
    requiredScopes: ["org:manage"],
    authorize: async (backend, auth) => {
      await backend.assertOrgAdmin(auth, "manage organization settings");
    },
    input: z
      .object({
        action: z.enum(["set_theme"]).describe("Organization setting operation to perform."),
        theme: OrgThemeInputSchema.nullable()
          .optional()
          .describe("For action='set_theme': theme configuration object, or null to reset to defaults."),
      })
      .superRefine((input, ctx) => {
        if (input.action === "set_theme" && input.theme === undefined) {
          ctx.addIssue({
            code: "custom",
            path: ["theme"],
            message: "Provide 'theme' (object, or null to reset to Flamingo defaults).",
          });
        }
      }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run: (backend, auth, input): Promise<unknown> => {
      switch (input.action) {
        case "set_theme":
          return backend.orgThemeSet(auth, { theme: input.theme ?? null });
      }
    },
  }),

  defineCommand({
    name: "inbox_read",
    title: "Read or Watch User Inbox",
    description: [
      "Read or live-watch the signed-in user's personal inbox event stream in this organization (`org:read`):",
      "`mode: 'list'` (default) — newest events first with `filter` (`'unread'`, `'all'`, `'archived'`), optional `databaseId`, `kind`, `beforeSeq`, `limit`;",
      "`mode: 'watch'` — long-poll for new events arriving after `afterSeq` up to `timeoutMs` (returns immediately when matching events exist).",
    ].join(" "),
    requiredScopes: ["org:read"],
    input: z.object({
      mode: z.enum(["list", "watch"]).default("list").describe("Whether to list recent inbox events or wait for new ones."),
      filter: InboxFilterSchema.optional().describe("For mode='list': 'unread' (default), 'all', or 'archived'."),
      databaseId: z.string().min(1).optional().describe("Optional database ID filter."),
      kind: InboxEventKindSchema.optional().describe("For mode='list': filter by event kind (e.g. 'pages.publish', 'notification')."),
      beforeSeq: z.number().int().positive().optional().describe("For mode='list': pagination cursor (return events with seq < beforeSeq)."),
      limit: z.number().int().min(1).max(MAX_INBOX_QUERY_LIMIT).optional().describe("For mode='list': max events to return (default 40)."),
      afterSeq: z.number().int().nonnegative().optional().describe("For mode='watch': return events with seq > afterSeq (defaults to latest seq)."),
      unreadOnly: z.boolean().optional().describe("For mode='watch': only wake on unread events."),
      timeoutMs: z.number().int().min(0).max(MAX_INBOX_WATCH_TIMEOUT_MS).optional().describe("For mode='watch': max wait in ms (default 25000)."),
      maxEvents: z.number().int().min(1).max(100).optional().describe("For mode='watch': max events to return (default 50)."),
    }),
    annotations: READ_ONLY,
    run: (backend, auth, input): Promise<unknown> => {
      if (input.mode === "watch") {
        return backend.inboxWatch(auth, {
          ...(input.afterSeq !== undefined ? { afterSeq: input.afterSeq } : {}),
          ...(input.databaseId !== undefined ? { databaseId: input.databaseId } : {}),
          ...(input.unreadOnly !== undefined ? { unreadOnly: input.unreadOnly } : {}),
          ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
          ...(input.maxEvents !== undefined ? { maxEvents: input.maxEvents } : {}),
        });
      }
      return backend.inboxQuery(auth, {
        ...(input.filter !== undefined ? { filter: input.filter } : {}),
        ...(input.databaseId !== undefined ? { databaseId: input.databaseId } : {}),
        ...(input.kind !== undefined ? { kind: input.kind } : {}),
        ...(input.beforeSeq !== undefined ? { beforeSeq: input.beforeSeq } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
      });
    },
  }),

  defineCommand({
    name: "inbox_manage",
    title: "Manage Inbox & Workspace Favorites",
    description: [
      "Send inbox notifications, mark/archive inbox events, or star/mute databases for the signed-in user (`org:read`):",
      "`notify` — post an unread notification to your inbox (or another org member's `recipientUserId` if org admin) with `title`, optional `body`, `databaseId`, `href`, `dedupeKey`;",
      "`mark_read` — mark one `eventId`, everything up to `upToSeq`, or `all: true` as read (pass `unread: true` with `eventId` to mark unread);",
      "`archive` — archive/unarchive an `eventId` (`archived: false` restores) or `allRead: true` to clear read events;",
      "`star` / `unstar` — add or remove a `databaseId` from the user's Starred favorites;",
      "`mute` / `unmute` — silence or restore unread inbox alerts for automatic events on a `databaseId`.",
    ].join(" "),
    requiredScopes: ["org:read"],
    input: z
      .object({
        action: z.enum(["notify", "mark_read", "archive", "star", "unstar", "mute", "unmute"]),
        databaseId: z.string().min(1).optional().describe("Target database ID (required for star/unstar/mute/unmute; optional for notify)."),
        title: InboxNotifySchema.shape.title.optional().describe("For action='notify': short notification headline."),
        body: InboxNotifySchema.shape.body.describe("For action='notify': optional details."),
        href: InboxNotifySchema.shape.href.describe("For action='notify': optional relative app link starting with '/'."),
        recipientUserId: InboxNotifySchema.shape.recipientUserId.describe("For action='notify': optional target user ID (org admins only)."),
        dedupeKey: InboxNotifySchema.shape.dedupeKey.describe("For action='notify': optional coalescing key."),
        eventId: z.string().min(1).optional().describe("For action='mark_read' or 'archive': specific event ID."),
        upToSeq: z.number().int().positive().optional().describe("For action='mark_read': mark all unread events with seq <= upToSeq as read."),
        all: z.boolean().optional().describe("For action='mark_read': mark all unread events as read."),
        unread: z.boolean().optional().describe("For action='mark_read' with eventId: mark the event unread again."),
        archived: z.boolean().optional().describe("For action='archive' with eventId: false to unarchive (default true)."),
        allRead: z.boolean().optional().describe("For action='archive': archive all read events."),
      })
      .superRefine((input, ctx) => {
        if (input.action === "notify" && !input.title) {
          ctx.addIssue({ code: "custom", path: ["title"], message: "Provide 'title' for action='notify'." });
        }
        if (
          (input.action === "star" ||
            input.action === "unstar" ||
            input.action === "mute" ||
            input.action === "unmute") &&
          !input.databaseId
        ) {
          ctx.addIssue({
            code: "custom",
            path: ["databaseId"],
            message: `Provide 'databaseId' for action='${input.action}'.`,
          });
        }
        if (
          input.action === "mark_read" &&
          !input.eventId &&
          input.upToSeq === undefined &&
          !input.all
        ) {
          ctx.addIssue({
            code: "custom",
            path: ["eventId"],
            message: "Provide 'eventId', 'upToSeq', or 'all: true' for action='mark_read'.",
          });
        }
        if (input.action === "archive" && !input.eventId && !input.allRead) {
          ctx.addIssue({
            code: "custom",
            path: ["eventId"],
            message: "Provide 'eventId' or 'allRead: true' for action='archive'.",
          });
        }
      }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    run: (backend, auth, input): Promise<unknown> => {
      switch (input.action) {
        case "notify":
          return backend.inboxNotify(auth, {
            title: input.title!,
            ...(input.body !== undefined ? { body: input.body } : {}),
            ...(input.databaseId !== undefined ? { databaseId: input.databaseId } : {}),
            ...(input.href !== undefined ? { href: input.href } : {}),
            ...(input.recipientUserId !== undefined ? { recipientUserId: input.recipientUserId } : {}),
            ...(input.dedupeKey !== undefined ? { dedupeKey: input.dedupeKey } : {}),
          });
        case "mark_read":
          return backend.inboxMarkRead(auth, {
            ...(input.eventId !== undefined ? { eventId: input.eventId } : {}),
            ...(input.upToSeq !== undefined ? { upToSeq: input.upToSeq } : {}),
            ...(input.all !== undefined ? { all: input.all } : {}),
            ...(input.unread !== undefined ? { unread: input.unread } : {}),
          });
        case "archive":
          return backend.inboxArchive(auth, {
            ...(input.eventId !== undefined ? { eventId: input.eventId } : {}),
            ...(input.archived !== undefined ? { archived: input.archived } : {}),
            ...(input.allRead !== undefined ? { allRead: input.allRead } : {}),
          });
        case "star":
          return backend.workspaceSetStarred(auth, { databaseId: input.databaseId!, starred: true });
        case "unstar":
          return backend.workspaceSetStarred(auth, { databaseId: input.databaseId!, starred: false });
        case "mute":
          return backend.workspaceSetMuted(auth, { databaseId: input.databaseId!, muted: true });
        case "unmute":
          return backend.workspaceSetMuted(auth, { databaseId: input.databaseId!, muted: false });
      }
    },
  }),
] as const;
