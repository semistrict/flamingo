import { z } from "zod";
import { assertScopes, defineCommand } from "../command.ts";
import { databaseId, peekStringField } from "./shared.ts";

const PAGE_THEME_MODES = ["inherit", "flamingo", "none"] as const;

export const PAGES_COMMANDS = [
  defineCommand({
    name: "pages_manage",
    title: "Manage Hosted Pages",
    description: [
      "List, read, create, update, and delete hosted pages (`flamingo:pages`) in one call and return the live `url`:",
      "`list` (`data:read`) — list all hosted pages with routes, titles, slugs, aliases, live URLs, and metadata (omits inline bodies);",
      "`get` (`data:read`) — inspect a single page by `id`, `route`, or `slug`, including its `body` (or `assetId`) and live `url`;",
      "`create` (`data:write`) — create a hosted page with `body` or `assetId` (`contentType` defaults to `'text/html; charset=utf-8'` when `body` is given). Strongly recommended: supply a human-readable `title` on HTML pages (optional; auto-generates a unique changeable `slug` route `/<slug>` when `route` is omitted, and changing `slug` keeps all prior links permanently redirecting with `308`);",
      "`update` (`data:write`) — locate an existing page by `id`, `targetRoute`, or `targetSlug` and update its content, metadata, `title`, or `slug` (updating `slug` keeps prior links permanently redirecting with `308`; pass `null` for `title` or `slug` to clear);",
      "`delete` (`data:write`) — delete a hosted page by `id`, `route`, or `slug`.",
    ].join(" "),
    requiredScopes: [["data:read", "data:write"]],
    authorize: async (_backend, auth, rawInput) => {
      const action = peekStringField(rawInput, "action");
      if (action === "list" || action === "get") {
        assertScopes(auth, "pages_manage", ["data:read"]);
      } else if (action === "create" || action === "update" || action === "delete") {
        assertScopes(auth, "pages_manage", ["data:write"]);
      }
    },
    input: z
      .object({
        databaseId: databaseId.describe("Target database ID."),
        action: z
          .enum(["list", "get", "create", "update", "delete"])
          .describe("Hosted page operation: 'list', 'get', 'create', 'update', or 'delete'."),
        id: z
          .string()
          .min(1)
          .refine((v) => !v.includes("/"), "id must be a document ID without '/'.")
          .optional()
          .describe("Document ID in flamingo:pages (locator for get/update/delete, or explicit ID on create)."),
        route: z
          .string()
          .min(1)
          .max(2048)
          .optional()
          .describe("Page route (e.g. '/', '/dashboard', '/app.js'). Locator for get/delete, or route to assign on create/update."),
        slug: z
          .string()
          .min(1)
          .max(128)
          .nullable()
          .optional()
          .describe("Page URL slug (locator for get/delete, or changeable slug on create/update; pass null on update to clear)."),
        targetRoute: z
          .string()
          .min(1)
          .max(2048)
          .optional()
          .describe("For action='update': existing route of the page to update when not locating by id or targetSlug."),
        targetSlug: z
          .string()
          .min(1)
          .max(128)
          .optional()
          .describe("For action='update': existing slug of the page to update when not locating by id or targetRoute."),
        title: z
          .string()
          .min(1)
          .max(200)
          .nullable()
          .optional()
          .describe(
            "Human-readable page title (strongly recommended on HTML pages; auto-generates a unique changeable slug route when route is omitted; pass null on update to clear).",
          ),
        body: z
          .string()
          .optional()
          .describe("Inline page content (e.g. HTML, CSS, JS, JSON) for create/update. Mutually exclusive with assetId."),
        assetId: z
          .string()
          .min(1)
          .optional()
          .describe("Staged R2 asset ID from assets_write({ action: 'upload' }) for create/update. Mutually exclusive with body."),
        contentType: z
          .string()
          .min(1)
          .max(256)
          .optional()
          .describe("MIME type (e.g. 'text/html; charset=utf-8'). Defaults to 'text/html; charset=utf-8' on create when body is given."),
        cacheControl: z.string().min(1).max(256).optional().describe("Optional HTTP Cache-Control header directive."),
        spaFallback: z.boolean().optional().describe("Serve this page as the SPA fallback for unmatched client-side routes."),
        hideChrome: z.boolean().optional().describe("Hide the Flamingo top bar chrome above this hosted page."),
        theme: z
          .enum(PAGE_THEME_MODES)
          .optional()
          .describe("Theme mode: 'inherit' (org theme, default), 'flamingo' (built-in palette), or 'none' (no injected CSS)."),
        ifVersion: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("For action='update': optimistic concurrency check against the current record version."),
        ignoreHtmlErrors: z
          .boolean()
          .optional()
          .describe("For create/update: override HTML lint/validation errors when saving an HTML page."),
      })
      .superRefine((input, ctx) => {
        if (input.action === "get" || input.action === "delete") {
          if (input.slug === null) {
            ctx.addIssue({ code: "custom", path: ["slug"], message: `slug cannot be null for action='${input.action}'.` });
          }
          if (!input.id && !input.route && !input.slug) {
            ctx.addIssue({
              code: "custom",
              path: ["id"],
              message: `Provide at least one of id, route, or slug for action='${input.action}'.`,
            });
          }
          return;
        }
        if (input.action === "create") {
          if (input.title === null) {
            ctx.addIssue({ code: "custom", path: ["title"], message: "title cannot be null for action='create'." });
          }
          if (input.slug === null) {
            ctx.addIssue({ code: "custom", path: ["slug"], message: "slug cannot be null for action='create'." });
          }
          if (input.body === undefined && input.assetId === undefined) {
            ctx.addIssue({
              code: "custom",
              path: ["body"],
              message: "Provide either body or assetId for action='create'.",
            });
          }
          if (input.body !== undefined && input.assetId !== undefined) {
            ctx.addIssue({
              code: "custom",
              path: ["assetId"],
              message: "Provide only one of body or assetId for action='create', not both.",
            });
          }
          if (!input.title && !input.slug && !input.route) {
            ctx.addIssue({
              code: "custom",
              path: ["route"],
              message: "Provide at least one of title, slug, or route for action='create'.",
            });
          }
          return;
        }
        if (input.action === "update") {
          if (!input.id && !input.targetRoute && !input.targetSlug) {
            ctx.addIssue({
              code: "custom",
              path: ["id"],
              message: "Provide at least one of id, targetRoute, or targetSlug to identify the page for action='update'.",
            });
          }
          if (input.body !== undefined && input.assetId !== undefined) {
            ctx.addIssue({
              code: "custom",
              path: ["assetId"],
              message: "Provide only one of body or assetId for action='update', not both.",
            });
          }
          const hasChange =
            input.title !== undefined ||
            input.slug !== undefined ||
            input.route !== undefined ||
            input.body !== undefined ||
            input.assetId !== undefined ||
            input.contentType !== undefined ||
            input.cacheControl !== undefined ||
            input.spaFallback !== undefined ||
            input.hideChrome !== undefined ||
            input.theme !== undefined;
          if (!hasChange) {
            ctx.addIssue({
              code: "custom",
              path: ["action"],
              message:
                "Provide at least one field to update (title, slug, route, body, assetId, contentType, cacheControl, spaFallback, hideChrome, or theme).",
            });
          }
        }
      }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    run: (backend, auth, input) => {
      switch (input.action) {
        case "list":
          return backend.pagesManage(auth, { databaseId: input.databaseId, action: "list" });
        case "get":
          return backend.pagesManage(auth, {
            databaseId: input.databaseId,
            action: "get",
            ...(input.id !== undefined ? { id: input.id } : {}),
            ...(input.route !== undefined ? { route: input.route } : {}),
            ...(typeof input.slug === "string" ? { slug: input.slug } : {}),
          });
        case "create":
          return backend.pagesManage(auth, {
            databaseId: input.databaseId,
            action: "create",
            ...(input.id !== undefined ? { id: input.id } : {}),
            ...(typeof input.title === "string" ? { title: input.title } : {}),
            ...(typeof input.slug === "string" ? { slug: input.slug } : {}),
            ...(input.route !== undefined ? { route: input.route } : {}),
            ...(input.body !== undefined ? { body: input.body } : {}),
            ...(input.assetId !== undefined ? { assetId: input.assetId } : {}),
            ...(input.contentType !== undefined ? { contentType: input.contentType } : {}),
            ...(input.cacheControl !== undefined ? { cacheControl: input.cacheControl } : {}),
            ...(input.spaFallback !== undefined ? { spaFallback: input.spaFallback } : {}),
            ...(input.hideChrome !== undefined ? { hideChrome: input.hideChrome } : {}),
            ...(input.theme !== undefined ? { theme: input.theme } : {}),
            ...(input.ignoreHtmlErrors !== undefined ? { ignoreHtmlErrors: input.ignoreHtmlErrors } : {}),
          });
        case "update":
          return backend.pagesManage(auth, {
            databaseId: input.databaseId,
            action: "update",
            ...(input.id !== undefined ? { id: input.id } : {}),
            ...(input.targetRoute !== undefined ? { targetRoute: input.targetRoute } : {}),
            ...(input.targetSlug !== undefined ? { targetSlug: input.targetSlug } : {}),
            ...(input.title !== undefined ? { title: input.title } : {}),
            ...(input.slug !== undefined ? { slug: input.slug } : {}),
            ...(input.route !== undefined ? { route: input.route } : {}),
            ...(input.body !== undefined ? { body: input.body } : {}),
            ...(input.assetId !== undefined ? { assetId: input.assetId } : {}),
            ...(input.contentType !== undefined ? { contentType: input.contentType } : {}),
            ...(input.cacheControl !== undefined ? { cacheControl: input.cacheControl } : {}),
            ...(input.spaFallback !== undefined ? { spaFallback: input.spaFallback } : {}),
            ...(input.hideChrome !== undefined ? { hideChrome: input.hideChrome } : {}),
            ...(input.theme !== undefined ? { theme: input.theme } : {}),
            ...(input.ifVersion !== undefined ? { ifVersion: input.ifVersion } : {}),
            ...(input.ignoreHtmlErrors !== undefined ? { ignoreHtmlErrors: input.ignoreHtmlErrors } : {}),
          });
        case "delete":
          return backend.pagesManage(auth, {
            databaseId: input.databaseId,
            action: "delete",
            ...(input.id !== undefined ? { id: input.id } : {}),
            ...(input.route !== undefined ? { route: input.route } : {}),
            ...(typeof input.slug === "string" ? { slug: input.slug } : {}),
          });
      }
    },
  }),
] as const;
