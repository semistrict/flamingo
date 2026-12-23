import { z } from "zod";
import {
  AssetTextEditSchema,
  BatchOperationSchema,
  DEFAULT_LIVE_QUERY_LIMIT,
  FullTextSearchSchema,
  LiveQueryEventTypeSchema,
  LiveQuerySchema,
  LogsQuerySchema,
  LogsWatchSchema,
  MAX_LIVE_QUERY_LIMIT,
  OrderByClauseSchema,
  parseDocumentPath,
  QueryWhereSchema,
  RulesTestInputSchema,
  VectorSearchSchema,
} from "@flamingo/protocol";
import { assertScopes, defineCommand } from "../command.ts";
import { siteId, READ_ONLY, peekStringField, forwardIssues } from "./shared.ts";

export const DATA_RULES_ASSETS_COMMANDS = [
  defineCommand({
    name: "rules_inspect",
    title: "Inspect, Test & Audit Security Rules",
    description: [
      "Read-only Security Rules, index, and audit inspection (`rules:read`; choose `action`, default `'get'`). Security Rules and indexes are deployed via Git (`flamingo.rules` and `flamingo.jsonc`):",
      "`get` — read the active Security Rules source, parsed AST, `indexes`, `indexedFields`, `fullTextFields`, and `vectorFields`;",
      "`test` — simulate `method` + `path` against active or draft `rules` with simulated `auth`, stored `resource`, and `requestData`;",
      "`audit` — audit active rules for compile errors, overly broad writes, and empty rulesets.",
    ].join(" "),
    requiredScopes: ["rules:read"],
    input: z
      .object({
        siteId,
        action: z
          .enum(["get", "test", "audit"])
          .default("get")
          .describe("Rules inspection action (default 'get')."),
        method: RulesTestInputSchema.shape.method.optional().describe("For action='test': operation method (get/list/create/update/delete/invoke)."),
        path: RulesTestInputSchema.shape.path.optional().describe("For action='test': document path, e.g. 'users/usr_1/notes/n1'."),
        rules: RulesTestInputSchema.shape.rules.describe("For action='test': optional draft rules source to test instead of active rules."),
        auth: RulesTestInputSchema.shape.auth.describe("For action='test': simulate a member with optional teams, teamLeads and isGuest (omitted = caller)."),
        resource: RulesTestInputSchema.shape.resource.describe("For action='test': stored document (omitted/null = does not exist)."),
        requestData: RulesTestInputSchema.shape.requestData.describe("For action='test': incoming write data (request.resource.data)."),
      })
      .superRefine((input, ctx) => {
        if (input.action === "test") {
          const parsed = RulesTestInputSchema.safeParse({
            method: input.method,
            path: input.path,
            ...(input.rules !== undefined ? { rules: input.rules } : {}),
            ...(input.auth !== undefined ? { auth: input.auth } : {}),
            ...(input.resource !== undefined ? { resource: input.resource } : {}),
            ...(input.requestData !== undefined ? { requestData: input.requestData } : {}),
          });
          if (!parsed.success) forwardIssues(parsed, ctx);
        }
      }),
    annotations: READ_ONLY,
    run: (backend, auth, input): Promise<unknown> => {
      switch (input.action) {
        case "get":
          return backend.rulesGet(auth, { siteId: input.siteId });
        case "test":
          return backend.rulesTest(auth, {
            siteId: input.siteId,
            method: input.method!,
            path: input.path!,
            ...(input.rules !== undefined ? { rules: input.rules } : {}),
            ...(input.auth !== undefined ? { auth: input.auth } : {}),
            ...(input.resource !== undefined ? { resource: input.resource } : {}),
            ...(input.requestData !== undefined ? { requestData: input.requestData } : {}),
          });
        case "audit":
          return backend.securityAudit(auth, { siteId: input.siteId });
      }
    },
  }),

  defineCommand({
    name: "roles_manage",
    title: "Manage Database Roles",
    description: [
      "Inspect or mutate database-scoped roles (`request.auth.token.flamingo.roles`):",
      "`action: 'list'` (`rules:read`) — list all database-scoped roles granted to principals in this database;",
      "`action: 'set'` (`rules:write`) — grant or replace database-scoped `roles` (e.g. `['editor']`, `['owner']`, or `[]` to revoke) for `principalId` (`usr_...`, `agt_...`, `tm_...` or `team:<slug>`).",
    ].join(" "),
    requiredScopes: [["rules:read", "rules:write"]],
    authorize: async (_backend, auth, rawInput) => {
      const action = peekStringField(rawInput, "action");
      if (action === "list") {
        assertScopes(auth, "roles_manage", ["rules:read"]);
      } else if (action === "set") {
        assertScopes(auth, "roles_manage", ["rules:write"]);
      }
    },
    input: z
      .object({
        siteId,
        action: z.enum(["list", "set"]).describe("Database role operation."),
        principalId: z.string().min(1).optional().describe("For action='set': user, agent or team ID, or team:<slug> (e.g. team:engineering)."),
        roles: z.array(z.string().min(1)).optional().describe("For action='set': roles to assign (replaces existing; pass [] to clear)."),
      })
      .superRefine((input, ctx) => {
        if (input.action === "set") {
          if (!input.principalId) ctx.addIssue({ code: "custom", path: ["principalId"], message: "principalId is required for action='set'." });
          if (input.roles === undefined) ctx.addIssue({ code: "custom", path: ["roles"], message: "roles is required for action='set'." });
        }
      }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    run: (backend, auth, input): Promise<unknown> => {
      if (input.action === "list") {
        return backend.rolesList(auth, { siteId: input.siteId });
      }
      return backend.rolesSet(auth, {
        siteId: input.siteId,
        principalId: input.principalId!,
        roles: input.roles!,
      });
    },
  }),

  defineCommand({
    name: "records_get",
    title: "Get Record",
    description:
      "Fetch a single record by exact document path (e.g. 'tasks/t_1' or 'users/usr_1/notes/n_1'). Evaluates Security Rules `allow get` (not `allow list`), expands `$asset` download URLs, and returns `NOT_FOUND` when the document does not exist.",
    requiredScopes: ["data:read"],
    input: z
      .object({
        siteId,
        path: z.string().min(1).describe("Document path with an even number of segments, e.g. 'tasks/t_1'."),
      })
      .superRefine((input, ctx) => {
        try {
          parseDocumentPath(input.path);
        } catch (err) {
          ctx.addIssue({
            code: "custom",
            path: ["path"],
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }),
    annotations: { ...READ_ONLY, openWorldHint: false },
    run: (backend, auth, input) =>
      backend.recordsGet(auth, {
        siteId: input.siteId,
        path: parseDocumentPath(input.path).documentPath,
      }),
  }),

  defineCommand({
    name: "records_query",
    title: "Query Records",
    description:
      "Filter, full-text search, vector similarity search, sort, and cursor-paginate a collection, collection-group, or recursive subtree prefix (default limit 25, max 100). A query reads at most 5000 candidate documents holding at most 16 MiB: an equality filter on an `indexedFields` field (or on `id`) narrows them, otherwise the whole scope is scanned; more fails with SCAN_LIMIT_EXCEEDED (details.reason says which limit), whose details.suggestedIndexedFields can be added to `indexedFields` in `flamingo.jsonc` and deployed via `flamingo deploy`; over 16 MiB, moving large values into files also helps. `search` covers the `fullTextFields` entries' fields and fails with a hint when it names a field no entry covering the scope declares.",
    requiredScopes: ["data:read"],
    input: z.object({
      siteId,
      collection: z.string().min(1),
      collectionGroup: z.boolean().default(false),
      recursive: z.boolean().default(false),
      where: QueryWhereSchema.optional(),
      search: FullTextSearchSchema.optional(),
      vector: VectorSearchSchema.optional(),
      orderBy: z.array(OrderByClauseSchema).max(4).optional(),
      limit: z.number().int().min(1).max(100).default(25),
      cursor: z.string().nullable().optional(),
      select: z.array(z.string().min(1)).optional(),
      explain: z.boolean().default(false),
    }),
    annotations: READ_ONLY,
    run: (backend, auth, { siteId, ...query }) => backend.recordsQuery(auth, { siteId, query }),
  }),

  defineCommand({
    name: "records_watch",
    title: "Watch / Long-Poll Records",
    description: [
      "Long-poll a collection, collection-group (`collectionGroup: true`), or recursive subtree (`recursive: true`, use `'*'` for the whole database) for up to `timeoutMs` (default 15000, max 30000).",
      `The initial snapshot accepts an integer limit in 1..${MAX_LIVE_QUERY_LIMIT} (default ${DEFAULT_LIVE_QUERY_LIMIT}).`,
      "With `returnOnFirst: true` (default), returns immediately if initial matching records exist (when `includeInitial: true` and no `events` filter) or as soon as the first matching live change (`create`/`update`/`delete`/`enter`/`leave`) arrives.",
      "Pass `afterSeq: previous.lastSeq` on subsequent calls for gapless catch-up + long-polling without re-fetching a full snapshot, or set `includeInitial: false` to wait only for new changes.",
      "Set `returnOnFirst: false` to collect up to `maxEvents` changes across the full `timeoutMs` window.",
    ].join(" "),
    requiredScopes: ["data:read"],
    input: LiveQuerySchema.extend({
      siteId,
      includeInitial: z.boolean().optional(),
      afterSeq: z.number().int().nonnegative().optional(),
      events: z.array(LiveQueryEventTypeSchema).min(1).optional(),
      timeoutMs: z.number().int().min(0).max(30_000).default(15_000),
      returnOnFirst: z.boolean().default(true),
      maxEvents: z.number().int().min(1).max(100).default(50),
    }),
    annotations: READ_ONLY,
    run: (backend, auth, { siteId, ...watch }) => backend.recordsWatch(auth, { siteId, watch }),
  }),

  defineCommand({
    name: "records_mutate",
    title: "Mutate Records",
    description:
      "Execute 1..100 create/update/delete operations atomically with $inc/$addUnique/$remove/$asset/$ref. Not idempotent by default: pass and reuse a stable `idempotencyKey` for safe retries (unkeyed retries can duplicate created records or double-apply `$inc`).",
    requiredScopes: ["data:write"],
    input: z.object({
      siteId,
      operations: z.array(BatchOperationSchema).min(1).max(100),
      idempotencyKey: z.string().min(1).optional(),
    }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    run: (backend, auth, input) => backend.recordsMutate(auth, input),
  }),

  defineCommand({
    name: "logs_read",
    title: "Read / Follow Database Logs",
    description: [
      "Read or long-poll a database's log (owners; kept 7 days / newest 10,000 entries): hosted page console output and uncaught errors (`source: 'page'`), failed calls (`'request'`: rule denials, invalid queries, quota, version conflicts), and outside API failures (`'api'`).",
      "`mode: 'query'` (default) — newest first; filter by `minLevel`, `sources`, `search`, `since`; page backwards with `beforeSeq: previous.nextBeforeSeq`.",
      "`mode: 'watch'` — long-poll (oldest first) for entries after `afterSeq`, waiting up to `timeoutMs` (default 15000, max 30000); pass `afterSeq: previous.lastSeq` on subsequent calls to follow without gaps.",
    ].join(" "),
    requiredScopes: ["data:read"],
    input: z.object({
      siteId,
      mode: z.enum(["query", "watch"]).default("query").describe("Read mode: 'query' (newest first) or 'watch' (long-poll after afterSeq)."),
      minLevel: LogsQuerySchema.shape.minLevel,
      sources: LogsQuerySchema.shape.sources,
      search: LogsQuerySchema.shape.search,
      since: LogsQuerySchema.shape.since,
      beforeSeq: LogsQuerySchema.shape.beforeSeq,
      limit: LogsQuerySchema.shape.limit.unwrap().optional().describe("For mode='query': max entries (default 50, max 200)."),
      afterSeq: LogsWatchSchema.shape.afterSeq,
      timeoutMs: LogsWatchSchema.shape.timeoutMs.unwrap().optional().describe("For mode='watch': wait time in ms (default 15000, max 30000)."),
      maxEntries: LogsWatchSchema.shape.maxEntries.unwrap().optional().describe("For mode='watch': max entries to return (default 100, max 200)."),
    }),
    annotations: READ_ONLY,
    run: (backend, auth, input): Promise<unknown> => {
      if (input.mode === "watch") {
        return backend.logsWatch(auth, {
          siteId: input.siteId,
          ...(input.minLevel !== undefined ? { minLevel: input.minLevel } : {}),
          ...(input.sources !== undefined ? { sources: input.sources } : {}),
          ...(input.afterSeq !== undefined ? { afterSeq: input.afterSeq } : {}),
          timeoutMs: input.timeoutMs ?? 15_000,
          maxEntries: input.maxEntries ?? 100,
        });
      }
      return backend.logsQuery(auth, {
        siteId: input.siteId,
        ...(input.minLevel !== undefined ? { minLevel: input.minLevel } : {}),
        ...(input.sources !== undefined ? { sources: input.sources } : {}),
        ...(input.search !== undefined ? { search: input.search } : {}),
        ...(input.since !== undefined ? { since: input.since } : {}),
        ...(input.beforeSeq !== undefined ? { beforeSeq: input.beforeSeq } : {}),
        limit: input.limit ?? 50,
      });
    },
  }),

  defineCommand({
    name: "assets_read",
    title: "Read / Search Text Asset",
    description:
      "Read a line range or search substring matches inside a text-based $asset field on a record (e.g. HTML/JS/CSS/JSON/Markdown) without downloading the whole file.",
    requiredScopes: ["data:read"],
    input: z.object({
      siteId,
      path: z.string().min(1),
      field: z.string().min(1).default("asset"),
      startLine: z.number().int().min(1).optional(),
      endLine: z.number().int().min(1).optional(),
      query: z.string().min(1).max(200).optional(),
      caseSensitive: z.boolean().optional(),
    }),
    annotations: READ_ONLY,
    run: (backend, auth, input) => backend.assetsReadText(auth, input),
  }),

  defineCommand({
    name: "assets_write",
    title: "Upload or Edit Asset",
    description: [
      "Upload files or partially edit text assets (`assets:write`; `edit` also requires `data:write`). Use `$asset` fields on records for videos, audio, PDFs, large images, and user uploads (never commit large media/binaries to Git — Git rejects blobs over 2 MiB); expanded `$asset.url` links (`/v1/assets/get/...`) are same-origin (`'self'`) and stream directly in `<video>`, `<audio>`, and `<img>` inside sandboxed pages with full HTTP Range (`206`) support up to 5 GiB.",
      "`action: 'upload'` — upload `<1 MiB` artifacts inline via `contentText` (UTF-8 text) or `contentBase64` in one step, or pass `sizeBytes` (up to 5 GiB) to mint a 2-phase upload intent (PUT to `uploadUrl` with `uploadHeaders`, or PUT each part and POST `multipart.complete.url`);",
      "`action: 'edit'` — atomically apply 1..100 exact find/replace `edits` to a text `$asset` field on a record (`path`, `field` default `'asset'`, optional `ifVersion`).",
    ].join(" "),
    requiredScopes: ["assets:write"],
    authorize: async (_backend, auth, rawInput) => {
      if (peekStringField(rawInput, "action") === "edit") {
        assertScopes(auth, "assets_write", ["assets:write", "data:write"]);
      }
    },
    input: z
      .object({
        siteId,
        action: z.enum(["upload", "edit"]).describe("Asset write operation: 'upload' or 'edit'."),
        filename: z.string().min(1).optional().describe("For action='upload': asset filename."),
        mimeType: z.string().min(1).optional().describe("For action='upload': MIME type."),
        sizeBytes: z.number().int().positive().optional().describe("For action='upload': file size in bytes (for 2-phase upload intent)."),
        contentBase64: z.string().optional().describe("For action='upload': inline base64 bytes (<1 MiB)."),
        contentText: z.string().optional().describe("For action='upload': inline UTF-8 text content (<1 MiB, e.g. HTML/JS/CSS/JSON/Markdown)."),
        path: z.string().min(1).optional().describe("For action='edit': document path containing the $asset field."),
        field: z.string().min(1).optional().describe("For action='edit': field name holding the $asset (default 'asset')."),
        edits: z.array(AssetTextEditSchema).min(1).max(100).optional().describe("For action='edit': exact find/replace edits."),
        ifVersion: z.number().int().positive().optional().describe("For action='edit': optimistic concurrency version."),
      })
      .superRefine((input, ctx) => {
        if (input.action === "upload") {
          if (!input.filename) ctx.addIssue({ code: "custom", path: ["filename"], message: "filename is required for action='upload'." });
          if (!input.mimeType) ctx.addIssue({ code: "custom", path: ["mimeType"], message: "mimeType is required for action='upload'." });
        } else if (input.action === "edit") {
          if (!input.path) ctx.addIssue({ code: "custom", path: ["path"], message: "path is required for action='edit'." });
          if (!input.edits) ctx.addIssue({ code: "custom", path: ["edits"], message: "edits is required for action='edit'." });
        }
      }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    run: async (backend, auth, input): Promise<unknown> => {
      if (input.action === "upload") {
        return backend.assetsUpload(auth, {
          siteId: input.siteId,
          filename: input.filename!,
          mimeType: input.mimeType!,
          ...(input.sizeBytes !== undefined ? { sizeBytes: input.sizeBytes } : {}),
          ...(input.contentBase64 !== undefined ? { contentBase64: input.contentBase64 } : {}),
          ...(input.contentText !== undefined ? { contentText: input.contentText } : {}),
        });
      }
      return backend.assetsEdit(auth, {
        siteId: input.siteId,
        path: input.path!,
        field: input.field ?? "asset",
        edits: input.edits!,
        ...(input.ifVersion !== undefined ? { ifVersion: input.ifVersion } : {}),
      });
    },
  }),
] as const;
