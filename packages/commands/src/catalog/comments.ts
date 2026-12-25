import { z } from "zod";
import { assertScopes, defineCommand } from "../command.ts";
import { siteId, peekStringField } from "./shared.ts";

export const COMMENTS_COMMANDS = [
  defineCommand({
    name: "comments_manage",
    title: "Manage Page Comments",
    description: [
      "List, read, create, reply to, resolve, reopen, and delete built-in hosted-page comments (`flamingo:comments`) in one call:",
      "`list` (`data:read`) — list comment threads of all pages of a site, or of every site you can open if you leave out `siteId` (default `status: 'open'`; filter by `route`, `status: 'open'|'resolved'|'all'`, `@mention` handle, or `mine: true` for threads the signed-in user started or replied to; up to `limit`, newest first with live `url` and `replyCount`);",
      "`get` (`data:read`) — inspect a single thread by `threadId` with all replies and aggregated emoji reactions;",
      "`create` (`data:write`) — open a new comment thread on `route` (defaults to `'/'`), optionally anchored to `quote` text;",
      "`reply` (`data:write`) — add a reply to an existing `threadId`;",
      "`resolve` / `reopen` (`data:write`) — mark a thread resolved or reopen it;",
      "`delete` (`data:write`) — delete a thread (and its child replies/reactions) by `threadId`, or delete a single reply by `threadId` + `replyId`.",
      "`author` and `resolvedBy` are stamped automatically by Flamingo.",
      "Named agents (`--agent` / `FLAMINGO_AGENT_NAME` / `X-Flamingo-Agent-Name`) can create, reply, resolve, reopen, and delete threads directly; unnamed generic agents are blocked by built-in `flamingo:comments` Security Rules.",
    ].join(" "),
    requiredScopes: [["data:read", "data:write"]],
    authorize: async (_backend, auth, rawInput) => {
      const action = peekStringField(rawInput, "action");
      if (action === "list" || action === "get") {
        assertScopes(auth, "comments_manage", ["data:read"]);
      } else if (
        action === "create" ||
        action === "reply" ||
        action === "resolve" ||
        action === "reopen" ||
        action === "delete"
      ) {
        assertScopes(auth, "comments_manage", ["data:write"]);
      }
    },
    input: z
      .object({
        siteId: siteId
          .optional()
          .describe("The site's ID, name or slug. Required, except for action='list', which without it covers every site you can open."),
        action: z
          .enum(["list", "get", "create", "reply", "resolve", "reopen", "delete"])
          .describe("Comment operation: 'list', 'get', 'create', 'reply', 'resolve', 'reopen', or 'delete'."),
        threadId: z
          .string()
          .min(1)
          .max(256)
          .refine(
            (v) => v.trim().length > 0 && !v.includes("/") && v !== "." && v !== "..",
            "threadId must be a document ID without '/'.",
          )
          .optional()
          .describe("Comment thread document ID in flamingo:comments (required for get, reply, resolve, reopen, and delete)."),
        replyId: z
          .string()
          .min(1)
          .max(256)
          .refine(
            (v) => v.trim().length > 0 && !v.includes("/") && v !== "." && v !== "..",
            "replyId must be a document ID without '/'.",
          )
          .optional()
          .describe("For action='delete': optional reply document ID to delete just that reply instead of the whole thread."),
        route: z
          .string()
          .min(1)
          .max(2048)
          .refine((v) => {
            const trimmed = v.trim();
            if (!trimmed) return false;
            const normalized = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
            return /^\/[A-Za-z0-9._~/-]*$/.test(normalized) && !normalized.includes("..") && !normalized.includes("//");
          }, "route must be a safe site path like '/' or '/dashboard' (no '..', '//', query string, or fragment).")
          .optional()
          .describe("Hosted page route (e.g. '/' or '/dashboard'). Filters action='list', or sets the target page on action='create' (defaults to '/')."),
        status: z
          .enum(["open", "resolved", "all"])
          .optional()
          .describe("For action='list': thread status filter ('open' default, 'resolved', or 'all')."),
        mention: z
          .string()
          .min(1)
          .max(128)
          .refine(
            (v) => v.trim().replace(/^@+/, "").length > 0,
            "mention must contain a handle (e.g. 'claude' or '@reviewer').",
          )
          .optional()
          .describe("For action='list': filter threads that mention this handle (with or without leading '@', case-insensitive)."),
        mine: z
          .boolean()
          .optional()
          .describe("For action='list': only threads that the signed-in user, or an agent acting for them, started or replied to (their replies are in `myReplies`)."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe("For action='list': maximum number of threads to return (1..100, default 50)."),
        body: z
          .string()
          .max(10_000)
          .optional()
          .describe("Comment or reply text (non-empty, up to 10,000 characters; required for action='create' and action='reply')."),
        quote: z
          .string()
          .min(1)
          .max(2000)
          .optional()
          .describe("For action='create': optional quoted text snippet to attach a text anchor ({ type: 'text', exact: quote }); omit for a general page comment ({ type: 'page' })."),
      })
      .superRefine((input, ctx) => {
        if (input.action !== "list" && input.siteId === undefined) {
          ctx.addIssue({
            code: "custom",
            path: ["siteId"],
            message: `Provide 'siteId' for action='${input.action}'.`,
          });
        }
        if (
          input.action === "get" ||
          input.action === "reply" ||
          input.action === "resolve" ||
          input.action === "reopen" ||
          input.action === "delete"
        ) {
          if (!input.threadId) {
            ctx.addIssue({
              code: "custom",
              path: ["threadId"],
              message: `Provide 'threadId' for action='${input.action}'.`,
            });
          }
        }
        if (input.action === "create" || input.action === "reply") {
          if (input.body === undefined || input.body.trim().length === 0) {
            ctx.addIssue({
              code: "custom",
              path: ["body"],
              message: `Provide a non-empty 'body' for action='${input.action}'.`,
            });
          }
        }
      }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    run: (backend, auth, input) => {
      switch (input.action) {
        case "list":
          return backend.commentsManage(auth, {
            ...(input.siteId !== undefined ? { siteId: input.siteId } : {}),
            action: "list",
            ...(input.route !== undefined ? { route: input.route } : {}),
            ...(input.status !== undefined ? { status: input.status } : {}),
            ...(input.mention !== undefined ? { mention: input.mention } : {}),
            ...(input.mine !== undefined ? { mine: input.mine } : {}),
            ...(input.limit !== undefined ? { limit: input.limit } : {}),
          });
        case "get":
          return backend.commentsManage(auth, {
            siteId: input.siteId!,
            action: "get",
            threadId: input.threadId!,
          });
        case "create":
          return backend.commentsManage(auth, {
            siteId: input.siteId!,
            action: "create",
            ...(input.route !== undefined ? { route: input.route } : {}),
            body: input.body!.trim(),
            ...(input.quote !== undefined && input.quote.trim().length > 0 ? { quote: input.quote.trim() } : {}),
          });
        case "reply":
          return backend.commentsManage(auth, {
            siteId: input.siteId!,
            action: "reply",
            threadId: input.threadId!,
            body: input.body!.trim(),
          });
        case "resolve":
          return backend.commentsManage(auth, {
            siteId: input.siteId!,
            action: "resolve",
            threadId: input.threadId!,
          });
        case "reopen":
          return backend.commentsManage(auth, {
            siteId: input.siteId!,
            action: "reopen",
            threadId: input.threadId!,
          });
        case "delete":
          return backend.commentsManage(auth, {
            siteId: input.siteId!,
            action: "delete",
            threadId: input.threadId!,
            ...(input.replyId !== undefined ? { replyId: input.replyId } : {}),
          });
      }
    },
  }),
] as const;
