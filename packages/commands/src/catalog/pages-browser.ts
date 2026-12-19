import { z } from "zod";
import { FlamingoError, PREVIEW_DEVICE_PRESETS, PreviewRoleUserInputSchema } from "@flamingo/protocol";
import { assertScopes, defineCommand } from "../command.ts";
import { databaseId, peekStringField, READ_ONLY } from "./shared.ts";

const browserSessionId = z
  .string()
  .min(1)
  .optional()
  .describe("Optional preview browser session ID (defaults to your active preview browser session).");
const browserAsRoles = z
  .array(z.string().min(1))
  .optional()
  .describe(
    "Database owner only: test the site under these exact roles (e.g. ['member'], ['viewer'], ['editor'], or []) with Security Rules enforced. Omit to interact as the logged-in user.",
  );
const browserAsUser = PreviewRoleUserInputSchema.optional().describe(
  "Database owner only: optionally simulate a different viewer UID/displayName/principalType alongside asRoles (defaults roles to ['member'] if asRoles is omitted).",
);
const browserElementRef = z.object({
  sessionId: browserSessionId,
  element: z
    .string()
    .optional()
    .describe("Human-readable element description (e.g. 'Submit button')."),
  ref: z.string().min(1).describe("Exact target element reference from browser_snapshot (e.g. 'e12')."),
});
const BROWSER_ACTION = { readOnlyHint: false, destructiveHint: false, idempotentHint: false } as const;

const PAGE_THEME_MODES = ["inherit", "flamingo", "none"] as const;

export const PAGES_BROWSER_COMMANDS = [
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

  defineCommand({
    name: "comments_manage",
    title: "Manage Page Comments",
    description: [
      "List, read, create, reply to, resolve, reopen, and delete built-in hosted-page comments (`flamingo:comments`) in one call:",
      "`list` (`data:read`) — list comment threads (default `status: 'open'`; filter by `route`, `status: 'open'|'resolved'|'all'`, or `@mention` handle, up to `limit`, newest first with live `url` and `replyCount`);",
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
        databaseId: databaseId.describe("Target database ID."),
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
            databaseId: input.databaseId,
            action: "list",
            ...(input.route !== undefined ? { route: input.route } : {}),
            ...(input.status !== undefined ? { status: input.status } : {}),
            ...(input.mention !== undefined ? { mention: input.mention } : {}),
            ...(input.limit !== undefined ? { limit: input.limit } : {}),
          });
        case "get":
          return backend.commentsManage(auth, {
            databaseId: input.databaseId,
            action: "get",
            threadId: input.threadId!,
          });
        case "create":
          return backend.commentsManage(auth, {
            databaseId: input.databaseId,
            action: "create",
            ...(input.route !== undefined ? { route: input.route } : {}),
            body: input.body!.trim(),
            ...(input.quote !== undefined && input.quote.trim().length > 0 ? { quote: input.quote.trim() } : {}),
          });
        case "reply":
          return backend.commentsManage(auth, {
            databaseId: input.databaseId,
            action: "reply",
            threadId: input.threadId!,
            body: input.body!.trim(),
          });
        case "resolve":
          return backend.commentsManage(auth, {
            databaseId: input.databaseId,
            action: "resolve",
            threadId: input.threadId!,
          });
        case "reopen":
          return backend.commentsManage(auth, {
            databaseId: input.databaseId,
            action: "reopen",
            threadId: input.threadId!,
          });
        case "delete":
          return backend.commentsManage(auth, {
            databaseId: input.databaseId,
            action: "delete",
            threadId: input.threadId!,
            ...(input.replyId !== undefined ? { replyId: input.replyId } : {}),
          });
      }
    },
  }),

  defineCommand({
    name: "pages_preview",
    title: "Preview HTML / Hosted Page",
    description: [
      "Render a saved flamingo:pages route or inline HTML in headless Chromium and return a PNG screenshot, contentHeight, console output, uncaught pageErrors, and failed/blocked requests so you can visually verify layout and fix runtime errors before sharing a site.",
      "Pass { databaseId, route } to render a saved hosted page with live database data (createSiteClient()), /npm/, /fonts/, and Security Rules.",
      "Pass { databaseId, html } to preview unsaved draft HTML inside that database's live Flamingo sandbox (createSiteClient() and sibling flamingo:pages assets work).",
      "Pass { html } without databaseId to preview standalone inline HTML in the same network-less sandbox (/npm/ and /fonts/ work).",
      "Follow org_inspect({ section: 'theme' }) styling & layout rules (transparent html/body/outer wrappers, fluid widths, fixed pixel heights for charts, content-driven height without vh/height:100% on html/body, and :root CSS variables).",
    ].join(" "),
    requiredScopes: ["data:read"],
    input: z.object({
      databaseId: z
        .string()
        .min(1)
        .optional()
        .describe("Target database ID. Required for a saved route; optional for inline html."),
      route: z
        .string()
        .min(1)
        .max(2048)
        .optional()
        .describe("Saved flamingo:pages route (e.g. '/' or '/tasks?tab=open'). Defaults to '/' when databaseId is given without html."),
      html: z
        .string()
        .min(1)
        .max(512_000)
        .optional()
        .describe("Inline HTML document to render (up to 512 KiB)."),
      device: z
        .enum(PREVIEW_DEVICE_PRESETS)
        .default("desktop")
        .describe(
          "Simulated device preset: 'desktop' (1280x800, 1x), 'mobile' (390x844, 2x, touch + mobile UA), 'mobile-landscape' (844x390), 'tablet' (820x1180, 2x, touch), or 'tablet-landscape' (1180x820). Explicit width/height/deviceScaleFactor/isMobile/hasTouch/userAgent override the preset.",
        ),
      width: z
        .number()
        .int()
        .min(240)
        .max(1920)
        .optional()
        .describe("Viewport width in CSS pixels (240..1920; overrides the device preset)."),
      height: z
        .number()
        .int()
        .min(240)
        .max(2400)
        .optional()
        .describe("Initial viewport height in CSS pixels (240..2400; overrides the device preset)."),
      deviceScaleFactor: z
        .number()
        .min(1)
        .max(3)
        .optional()
        .describe("Device pixel ratio (1..3; overrides the device preset, e.g. 2 for Retina/mobile)."),
      isMobile: z
        .boolean()
        .optional()
        .describe("Emulate mobile viewport meta tag and mobile browser mode (overrides the device preset)."),
      hasTouch: z
        .boolean()
        .optional()
        .describe("Emulate touch input and coarse pointer media queries (overrides the device preset)."),
      userAgent: z
        .string()
        .min(1)
        .max(512)
        .optional()
        .describe("Custom User-Agent header (overrides the device preset)."),
      fullPage: z
        .boolean()
        .default(true)
        .describe("Capture full scrollable height up to 4000px (default true); false captures only the initial viewport."),
      colorScheme: z
        .enum(["dark", "light"])
        .default("dark")
        .describe("Emulated prefers-color-scheme ('dark' or 'light', default 'dark')."),
      waitMs: z
        .number()
        .int()
        .min(0)
        .max(5000)
        .default(250)
        .describe("Extra settle delay in ms after load (0..5000, default 250) for async createSiteClient() renders."),
      hideChrome: z
        .boolean()
        .default(true)
        .describe("Hide the Flamingo top bar in the preview screenshot (default true)."),
      actions: z
        .array(
          z.discriminatedUnion("op", [
            z.object({
              op: z.literal("click"),
              selector: z.string().min(1).describe("CSS selector inside the page to click."),
            }),
            z.object({
              op: z.literal("fill"),
              selector: z.string().min(1).describe("CSS selector of an input, textarea, or select to fill."),
              value: z.string().describe("Text value to enter."),
            }),
            z.object({
              op: z.literal("wait"),
              ms: z.number().int().min(0).max(5000).optional().describe("Wait duration in ms (0..5000)."),
              selector: z.string().min(1).optional().describe("Optional CSS selector to wait for."),
            }),
          ]),
        )
        .max(20)
        .optional()
        .describe(
          "Optional interactive steps (click, fill, wait) executed inside the page after initial load before taking the screenshot.",
        ),
      asRoles: browserAsRoles,
      asUser: browserAsUser,
    }),
    annotations: READ_ONLY,
    run: (backend, auth, input) => {
      if (!input.databaseId && !input.html) {
        throw new FlamingoError(
          "INVALID_QUERY",
          "Provide 'databaseId' (to preview a hosted flamingo:pages route) or 'html' (to preview inline HTML).",
          {
            hint: "Pass { databaseId, route: '/' } for a saved site page, { databaseId, html } for draft HTML in that database's sandbox, or { html } for standalone HTML.",
          },
        );
      }
      if (input.route !== undefined && !input.databaseId) {
        throw new FlamingoError("INVALID_QUERY", "'route' requires 'databaseId'.", {
          hint: "Pass databaseId alongside route, or pass html alone for a standalone preview.",
        });
      }
      return backend.pagesPreview(auth, input);
    },
    formatResult: (result) => {
      const { screenshotBase64, ...meta } = result;
      return [
        { type: "text", text: JSON.stringify(meta, null, 2) },
        { type: "image", data: screenshotBase64, mimeType: result.mimeType },
      ];
    },
  }),

  /* ----------------------------- Interactive Preview Browser (Playwright-MCP style) ----------------------------- */

  defineCommand({
    name: "browser_navigate",
    title: "Navigate Preview Browser",
    description: [
      "Open (or reuse) a persistent headless preview browser session and navigate to a Flamingo hosted page ({ databaseId, route }), draft HTML inside a database sandbox ({ databaseId, html }), standalone inline HTML ({ html }), or a Flamingo site URL ({ url }).",
      "Returns a structured ARIA accessibility snapshot with [ref=eN] element references for subsequent browser_* calls.",
      "By default interacts as the logged-in user; database owners can pass asRoles (and optional asUser) to test the site as another role.",
    ].join(" "),
    requiredScopes: ["data:read"],
    input: z.object({
      sessionId: browserSessionId,
      databaseId: z.string().min(1).optional().describe("Target database ID (required for saved pages or draft HTML with createSiteClient())."),
      route: z.string().min(1).max(2048).optional().describe("Database-relative route (e.g. '/' or '/tasks?tab=open')."),
      html: z.string().min(1).max(512_000).optional().describe("Inline HTML document to render (draft inside databaseId sandbox, or standalone without databaseId)."),
      url: z.string().min(1).max(2048).optional().describe("Same-origin Flamingo site URL (/sites/<orgId>/<databaseId>/...) or relative route within the active database tab."),
      device: z.enum(PREVIEW_DEVICE_PRESETS).optional().describe("Simulated device preset (desktop, mobile, mobile-landscape, tablet, tablet-landscape)."),
      width: z.number().int().min(240).max(1920).optional().describe("Viewport width in CSS pixels (240..1920)."),
      height: z.number().int().min(240).max(2400).optional().describe("Viewport height in CSS pixels (240..2400)."),
      deviceScaleFactor: z.number().min(1).max(3).optional().describe("Device pixel ratio (1..3)."),
      isMobile: z.boolean().optional().describe("Emulate mobile viewport and browser mode."),
      hasTouch: z.boolean().optional().describe("Emulate touch input."),
      userAgent: z.string().min(1).max(512).optional().describe("Custom User-Agent header."),
      colorScheme: z.enum(["dark", "light"]).optional().describe("Emulated prefers-color-scheme ('dark' or 'light')."),
      hideChrome: z.boolean().optional().describe("Hide the Flamingo top bar chrome (default true)."),
      asRoles: browserAsRoles,
      asUser: browserAsUser,
    }),
    annotations: BROWSER_ACTION,
    run: (backend, auth, input) => backend.browserNavigate(auth, input),
  }),

  defineCommand({
    name: "browser_navigate_back",
    title: "Navigate Back",
    description: "Go back to the previous page in the active preview browser tab's history and return an updated ARIA snapshot.",
    requiredScopes: ["data:read"],
    input: z.object({ sessionId: browserSessionId }),
    annotations: BROWSER_ACTION,
    run: (backend, auth, input) => backend.browserNavigateBack(auth, input),
  }),

  defineCommand({
    name: "browser_navigate_forward",
    title: "Navigate Forward",
    description: "Go forward to the next page in the active preview browser tab's history and return an updated ARIA snapshot.",
    requiredScopes: ["data:read"],
    input: z.object({ sessionId: browserSessionId }),
    annotations: BROWSER_ACTION,
    run: (backend, auth, input) => backend.browserNavigateForward(auth, input),
  }),

  defineCommand({
    name: "browser_reload",
    title: "Reload Page",
    description: "Reload the current page in the active preview browser tab and return an updated ARIA snapshot.",
    requiredScopes: ["data:read"],
    input: z.object({ sessionId: browserSessionId }),
    annotations: BROWSER_ACTION,
    run: (backend, auth, input) => backend.browserReload(auth, input),
  }),

  defineCommand({
    name: "browser_snapshot",
    title: "Page Accessibility Snapshot",
    description:
      "Capture a structured ARIA accessibility tree snapshot of the current preview page with [ref=eN] element references. Prefer this over screenshots for finding and interacting with elements.",
    requiredScopes: ["data:read"],
    input: z.object({
      sessionId: browserSessionId,
      onlyInteractive: z
        .boolean()
        .optional()
        .describe("Only include interactive elements like buttons, links, inputs, and clickable controls (default false)."),
      includePatterns: z
        .array(z.string().min(1))
        .optional()
        .describe('Only include snapshot lines matching these case-insensitive patterns (e.g. ["button", "textbox", "Save"]).'),
    }),
    annotations: READ_ONLY,
    run: (backend, auth, input) => backend.browserSnapshot(auth, input),
  }),

  defineCommand({
    name: "browser_click",
    title: "Click Element",
    description: "Click (or double-click / right-click / modifier-click) an element referenced by [ref=eN] from browser_snapshot, then return an updated ARIA snapshot.",
    requiredScopes: ["data:read"],
    input: browserElementRef.extend({
      doubleClick: z.boolean().optional().describe("Perform a double click instead of a single click."),
      button: z.enum(["left", "right", "middle"]).optional().describe("Mouse button to click (default 'left')."),
      modifiers: z
        .array(z.enum(["Alt", "Control", "ControlOrMeta", "Meta", "Shift"]))
        .optional()
        .describe("Modifier keys to hold during the click."),
    }),
    annotations: BROWSER_ACTION,
    run: (backend, auth, input) => backend.browserClick(auth, input),
  }),

  defineCommand({
    name: "browser_hover",
    title: "Hover Element",
    description: "Hover the mouse pointer over an element referenced by [ref=eN] from browser_snapshot and return an updated ARIA snapshot.",
    requiredScopes: ["data:read"],
    input: browserElementRef,
    annotations: READ_ONLY,
    run: (backend, auth, input) => backend.browserHover(auth, input),
  }),

  defineCommand({
    name: "browser_drag",
    title: "Drag and Drop",
    description: "Perform drag and drop between two elements referenced by startRef and endRef from browser_snapshot, then return an updated ARIA snapshot.",
    requiredScopes: ["data:read"],
    input: z.object({
      sessionId: browserSessionId,
      startElement: z.string().min(1).describe("Human-readable source element description."),
      startRef: z.string().min(1).describe("Source element reference from browser_snapshot."),
      endElement: z.string().min(1).describe("Human-readable target element description."),
      endRef: z.string().min(1).describe("Target element reference from browser_snapshot."),
    }),
    annotations: BROWSER_ACTION,
    run: (backend, auth, input) => backend.browserDrag(auth, input),
  }),

  defineCommand({
    name: "browser_type",
    title: "Type Text",
    description: "Type or fill text into an editable element referenced by [ref=eN] from browser_snapshot, optionally pressing Enter to submit.",
    requiredScopes: ["data:read"],
    input: browserElementRef.extend({
      text: z.string().describe("Text to enter into the element."),
      submit: z.boolean().optional().describe("Press Enter after typing to submit."),
      slowly: z
        .boolean()
        .optional()
        .describe("Type one character at a time (triggers per-keystroke handlers); default fills immediately."),
    }),
    annotations: BROWSER_ACTION,
    run: (backend, auth, input) => backend.browserType(auth, input),
  }),

  defineCommand({
    name: "browser_fill_form",
    title: "Fill Form Fields",
    description: "Fill multiple form fields (textbox, checkbox, radio, combobox, slider) in a single call using element refs from browser_snapshot.",
    requiredScopes: ["data:read"],
    input: z.object({
      sessionId: browserSessionId,
      fields: z
        .array(
          z.object({
            name: z.string().min(1).describe("Human-readable field name."),
            type: z.enum(["textbox", "checkbox", "radio", "combobox", "slider"]).describe("Control type."),
            ref: z.string().min(1).describe("Exact field reference from browser_snapshot."),
            value: z
              .string()
              .describe("Value to set ('true'/'false' for checkbox/radio; option value or label for combobox)."),
          }),
        )
        .min(1)
        .max(50),
    }),
    annotations: BROWSER_ACTION,
    run: (backend, auth, input) => backend.browserFillForm(auth, input),
  }),

  defineCommand({
    name: "browser_select_option",
    title: "Select Dropdown Option",
    description: "Select one or more options by value or visible label in a <select> dropdown referenced by [ref=eN].",
    requiredScopes: ["data:read"],
    input: browserElementRef.extend({
      values: z.array(z.string()).describe("Option values or visible labels to select."),
    }),
    annotations: BROWSER_ACTION,
    run: (backend, auth, input) => backend.browserSelectOption(auth, input),
  }),

  defineCommand({
    name: "browser_press_key",
    title: "Press Keyboard Key",
    description: "Press a key or key combination on the keyboard (e.g. 'Enter', 'Escape', 'Tab', 'ArrowDown', 'Control+a').",
    requiredScopes: ["data:read"],
    input: z.object({
      sessionId: browserSessionId,
      key: z.string().min(1).describe("Key name or combo (e.g. 'Enter', 'ArrowLeft', 'a', 'Shift+Tab')."),
    }),
    annotations: BROWSER_ACTION,
    run: (backend, auth, input) => backend.browserPressKey(auth, input),
  }),

  defineCommand({
    name: "browser_mouse_move_xy",
    title: "Move Mouse to Coordinates",
    description: "Move the mouse cursor to viewport coordinates (x, y).",
    requiredScopes: ["data:read"],
    input: z.object({
      sessionId: browserSessionId,
      element: z.string().optional().describe("Human-readable description of the target area."),
      x: z.number().describe("X coordinate in CSS pixels."),
      y: z.number().describe("Y coordinate in CSS pixels."),
    }),
    annotations: READ_ONLY,
    run: (backend, auth, input) => backend.browserMouseMoveXy(auth, input),
  }),

  defineCommand({
    name: "browser_mouse_click_xy",
    title: "Click at Coordinates",
    description: "Click the mouse at viewport coordinates (x, y). Prefer browser_click with snapshot refs when possible.",
    requiredScopes: ["data:read"],
    input: z.object({
      sessionId: browserSessionId,
      element: z.string().optional().describe("Human-readable description of the target area."),
      x: z.number().describe("X coordinate in CSS pixels."),
      y: z.number().describe("Y coordinate in CSS pixels."),
      button: z.enum(["left", "right", "middle"]).optional().describe("Mouse button (default 'left')."),
      doubleClick: z.boolean().optional().describe("Double-click at the coordinates."),
    }),
    annotations: BROWSER_ACTION,
    run: (backend, auth, input) => backend.browserMouseClickXy(auth, input),
  }),

  defineCommand({
    name: "browser_mouse_drag_xy",
    title: "Drag Mouse Between Coordinates",
    description: "Drag the left mouse button from (startX, startY) to (endX, endY).",
    requiredScopes: ["data:read"],
    input: z.object({
      sessionId: browserSessionId,
      element: z.string().optional().describe("Human-readable description of the drag operation."),
      startX: z.number().describe("Start X coordinate in CSS pixels."),
      startY: z.number().describe("Start Y coordinate in CSS pixels."),
      endX: z.number().describe("End X coordinate in CSS pixels."),
      endY: z.number().describe("End Y coordinate in CSS pixels."),
    }),
    annotations: BROWSER_ACTION,
    run: (backend, auth, input) => backend.browserMouseDragXy(auth, input),
  }),

  defineCommand({
    name: "browser_take_screenshot",
    title: "Take Browser Screenshot",
    description:
      "Capture a PNG or JPEG screenshot of the current preview viewport, the full scrollable page (fullPage: true), or a specific element by [ref=eN]. Use browser_snapshot for interactive refs.",
    requiredScopes: ["data:read"],
    input: z.object({
      sessionId: browserSessionId,
      type: z.enum(["png", "jpeg"]).optional().describe("Image format ('png' default, or 'jpeg')."),
      raw: z.boolean().optional().describe("Return uncompressed PNG (overrides type)."),
      fullPage: z.boolean().optional().describe("Capture full scrollable height up to 12000px (cannot combine with ref)."),
      element: z.string().optional().describe("Human-readable element description when capturing a specific element."),
      ref: z.string().min(1).optional().describe("Exact target element ref from browser_snapshot to screenshot only that element."),
    }),
    annotations: READ_ONLY,
    run: (backend, auth, input) => backend.browserTakeScreenshot(auth, input),
    formatResult: (result) => {
      const { screenshotBase64, ...meta } = result;
      return [
        { type: "text", text: JSON.stringify(meta, null, 2) },
        { type: "image", data: screenshotBase64, mimeType: result.mimeType },
      ];
    },
  }),

  defineCommand({
    name: "browser_console_messages",
    title: "Get Browser Console Messages",
    description: "Return console logs and uncaught pageErrors captured in the active preview browser tab.",
    requiredScopes: ["data:read"],
    input: z.object({
      sessionId: browserSessionId,
      level: z
        .enum(["error", "warning", "info", "debug"])
        .optional()
        .describe("Minimum severity level to return ('error', 'warning', 'info' default, or 'debug')."),
      clear: z.boolean().optional().describe("Clear buffered console messages after returning them."),
    }),
    annotations: READ_ONLY,
    run: (backend, auth, input) => backend.browserConsoleMessages(auth, input),
  }),

  defineCommand({
    name: "browser_network_requests",
    title: "List Browser Network Requests",
    description:
      "Return network requests recorded in the active preview browser tab (including HTTP failures and sandbox-blocked requests with redacted sandbox tokens).",
    requiredScopes: ["data:read"],
    input: z.object({
      sessionId: browserSessionId,
      includeStatic: z
        .boolean()
        .optional()
        .describe("Include successful static assets (images, fonts, scripts, styles). Defaults to false (dynamic + failed/blocked only)."),
      clear: z.boolean().optional().describe("Clear recorded network requests after returning them."),
    }),
    annotations: READ_ONLY,
    run: (backend, auth, input) => backend.browserNetworkRequests(auth, input),
  }),

  defineCommand({
    name: "browser_evaluate",
    title: "Evaluate JavaScript in Page",
    description:
      "Evaluate JavaScript with top-level await, multiple statements or a function expression (`() => ...` or `(element) => ...` when ref is provided) strictly inside the sandboxed preview page frame and return its JSON result.",
    requiredScopes: ["data:read"],
    input: z.object({
      sessionId: browserSessionId,
      function: z.string().min(1).describe("JavaScript function expression: `() => { ... }` or `(element) => { ... }` when ref is provided."),
      element: z.string().optional().describe("Human-readable element description when ref is provided."),
      ref: z.string().min(1).optional().describe("Optional target element ref from browser_snapshot passed as the argument."),
    }),
    annotations: BROWSER_ACTION,
    run: (backend, auth, input) => backend.browserEvaluate(auth, input),
  }),

  defineCommand({
    name: "browser_wait_for",
    title: "Wait For Condition",
    description: "Wait for text to appear, text to disappear, or a specified number of seconds to pass, then return an updated ARIA snapshot.",
    requiredScopes: ["data:read"],
    input: z.object({
      sessionId: browserSessionId,
      time: z.number().min(0).max(30).optional().describe("Duration to wait in seconds (0..30)."),
      text: z.string().min(1).optional().describe("Visible text to wait for to appear."),
      textGone: z.string().min(1).optional().describe("Visible text to wait for to disappear."),
    }),
    annotations: READ_ONLY,
    run: (backend, auth, input) => backend.browserWaitFor(auth, input),
  }),

  defineCommand({
    name: "browser_handle_dialog",
    title: "Configure / Handle Dialog",
    description:
      "Configure how the next JavaScript alert/confirm/prompt dialog triggered during a subsequent browser tool action on the active preview tab is handled (accept or dismiss, with optional promptText). Applies to dialogs raised while attached during tool turns, not asynchronous timers firing while disconnected.",
    requiredScopes: ["data:read"],
    input: z.object({
      sessionId: browserSessionId,
      accept: z.boolean().describe("True to accept the dialog, false to dismiss it."),
      promptText: z.string().optional().describe("Text to enter when accepting a prompt() dialog."),
    }),
    annotations: BROWSER_ACTION,
    run: (backend, auth, input) => backend.browserHandleDialog(auth, input),
  }),

  defineCommand({
    name: "browser_file_upload",
    title: "Upload Files to File Input",
    description: "Populate an <input type=\"file\"> referenced by [ref=eN] with base64-encoded file payloads and dispatch input/change events.",
    requiredScopes: ["data:read"],
    input: browserElementRef.extend({
      files: z
        .array(
          z.object({
            name: z.string().min(1).describe("Filename (e.g. 'avatar.png')."),
            mimeType: z.string().min(1).describe("MIME type (e.g. 'image/png' or 'text/plain')."),
            contentBase64: z.string().describe("Base64-encoded file bytes."),
          }),
        )
        .min(1)
        .max(10),
    }),
    annotations: BROWSER_ACTION,
    run: (backend, auth, input) => backend.browserFileUpload(auth, input),
  }),

  defineCommand({
    name: "browser_resize",
    title: "Resize Preview Viewport",
    description: "Resize the preview browser viewport (or switch device preset / colorScheme) and return an updated ARIA snapshot.",
    requiredScopes: ["data:read"],
    input: z.object({
      sessionId: browserSessionId,
      width: z.number().int().min(240).max(1920).optional().describe("New viewport width in CSS pixels (240..1920)."),
      height: z.number().int().min(240).max(2400).optional().describe("New viewport height in CSS pixels (240..2400)."),
      device: z.enum(PREVIEW_DEVICE_PRESETS).optional().describe("Switch to a simulated device preset."),
      colorScheme: z.enum(["dark", "light"]).optional().describe("Switch emulated prefers-color-scheme ('dark' or 'light')."),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    run: (backend, auth, input) => backend.browserResize(auth, input),
  }),

  defineCommand({
    name: "browser_tabs",
    title: "Manage Preview Browser Tabs",
    description: "List, open, select, or close tabs in the active preview browser session.",
    requiredScopes: ["data:read"],
    input: z.object({
      sessionId: browserSessionId,
      action: z.enum(["list", "new", "select", "close"]).describe("Tab operation: 'list', 'new', 'select', or 'close'."),
      index: z.number().int().min(0).optional().describe("Zero-based tab index (required for 'select', optional for 'close')."),
      databaseId: z.string().min(1).optional().describe("Optional target database ID when opening a new tab."),
      route: z.string().min(1).max(2048).optional().describe("Optional database-relative route when opening a new tab."),
      html: z.string().min(1).max(512_000).optional().describe("Optional inline HTML when opening a new tab."),
      url: z.string().min(1).max(2048).optional().describe("Optional Flamingo site URL when opening a new tab."),
      asRoles: browserAsRoles,
      asUser: browserAsUser,
    }),
    annotations: BROWSER_ACTION,
    run: (backend, auth, input) => backend.browserTabs(auth, input),
  }),

  defineCommand({
    name: "browser_set_role",
    title: "Switch Preview Role (Test As User/Role)",
    description: [
      "Database owner only: switch the active preview tab to interact as another role (e.g. roles: ['member'], ['viewer'], ['editor'], or []) and optional simulated user identity, reloading the page with Security Rules enforced.",
      "Pass roles: null to reset back to the real logged-in user's identity and roles.",
    ].join(" "),
    requiredScopes: ["data:read"],
    input: z.object({
      sessionId: browserSessionId,
      roles: z
        .array(z.string().min(1))
        .nullable()
        .describe("Exact roles to simulate (e.g. ['member'], ['viewer'], ['editor']), or null to reset to the logged-in user."),
      user: PreviewRoleUserInputSchema.optional().describe("Optional simulated viewer UID, displayName, and principalType (ignored when roles is null)."),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    run: (backend, auth, input) => backend.browserSetRole(auth, input),
  }),

  defineCommand({
    name: "browser_close",
    title: "Close Preview Browser",
    description: "Close the active preview browser session and release its remote Chromium resources.",
    requiredScopes: ["data:read"],
    input: z.object({ sessionId: browserSessionId }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    run: (backend, auth, input) => backend.browserClose(auth, input),
  }),
] as const;
