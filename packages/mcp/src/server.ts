import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  AssetTextEditSchema,
  BatchOperationSchema,
  DatabaseRulesBundleSchema,
  FullTextSearchSchema,
  OrderByClauseSchema,
  PAGE_API_METHODS,
  PageApiSchema,
  type PageApi,
  QueryWhereSchema,
  RulesTestInputSchema,
  toFlamingoError,
  VectorSearchSchema,
  type AssetTextEdit,
  type AuthContext,
  type BatchOperation,
  type CreateDatabaseInput,
  type DatabaseRulesBundle,
  type QueryRequest,
  type RulesTestInput,
  type SecurityAuditReport,
  type UsageReport,
} from "@flamingo/protocol";

export interface FlamingoMcpBackend {
  tenantOverview(auth: AuthContext): Promise<unknown>;
  databaseCreate(
    auth: AuthContext,
    input: CreateDatabaseInput,
  ): Promise<unknown>;
  templatesList(auth: AuthContext): Promise<unknown>;
  databaseTemplateSet(
    auth: AuthContext,
    input: { databaseId: string; template: { title: string; description?: string } | null },
  ): Promise<unknown>;
  databaseDelete(
    auth: AuthContext,
    input: { databaseId: string; confirmDatabaseId: string },
  ): Promise<unknown>;
  databaseCheckpoint(
    auth: AuthContext,
    input: { databaseId: string; label?: string },
  ): Promise<unknown>;
  databaseRollback(
    auth: AuthContext,
    input: { databaseId: string; checkpointId: string },
  ): Promise<unknown>;
  rulesGet(auth: AuthContext, input: { databaseId: string }): Promise<unknown>;
  rulesPlan(
    auth: AuthContext,
    input: { databaseId: string; bundle: DatabaseRulesBundle },
  ): Promise<unknown>;
  rulesApply(
    auth: AuthContext,
    input: { databaseId: string; bundle: DatabaseRulesBundle; idempotencyKey?: string },
  ): Promise<unknown>;
  rulesTest(auth: AuthContext, input: RulesTestInput & { databaseId: string }): Promise<unknown>;
  securityAudit(auth: AuthContext, input: { databaseId: string }): Promise<SecurityAuditReport>;
  recordsQuery(auth: AuthContext, input: { databaseId: string; query: QueryRequest }): Promise<unknown>;
  recordsMutate(
    auth: AuthContext,
    input: { databaseId: string; operations: BatchOperation[]; idempotencyKey?: string },
  ): Promise<unknown>;
  sessionsManage(
    auth: AuthContext,
    input: {
      databaseId: string;
      action: "create" | "get" | "add_participant" | "remove_participant" | "close";
      sessionId?: string;
      agentId?: string;
      participants?: string[];
      participantId?: string;
      metadata?: Record<string, unknown>;
    },
  ): Promise<unknown>;
  assetsUpload(
    auth: AuthContext,
    input: {
      databaseId: string;
      filename: string;
      mimeType: string;
      sizeBytes?: number;
      sha256?: string;
      contentBase64?: string;
    },
  ): Promise<unknown>;
  assetsReadText(
    auth: AuthContext,
    input: {
      databaseId: string;
      path: string;
      field?: string;
      startLine?: number;
      endLine?: number;
      query?: string;
      caseSensitive?: boolean;
    },
  ): Promise<unknown>;
  assetsEdit(
    auth: AuthContext,
    input: {
      databaseId: string;
      path: string;
      field?: string;
      edits: AssetTextEdit[];
      ifVersion?: number;
    },
  ): Promise<unknown>;
  usageReport(auth: AuthContext, input: { databaseId?: string }): Promise<UsageReport>;
  apisList(auth: AuthContext, input: { databaseId: string }): Promise<unknown>;
  apisInstall(auth: AuthContext, input: { databaseId: string; id: string; api: PageApi }): Promise<unknown>;
  apisRemove(auth: AuthContext, input: { databaseId: string; id: string }): Promise<unknown>;
  apisFetch(
    auth: AuthContext,
    input: { databaseId: string; url: string; method: string; headers?: Record<string, string>; body?: string },
  ): Promise<unknown>;
  secretsRequest(
    auth: AuthContext,
    input: { databaseId: string; path: string; field: string; label?: string },
  ): Promise<unknown>;
  docsGet(slug: string): Promise<{ slug: string; markdown: string }>;
  recordToolCall?(auth: AuthContext, toolName: string, databaseId?: string): Promise<void>;
}

export interface CreateFlamingoMcpOptions {
  backend: FlamingoMcpBackend;
  auth: AuthContext;
}

/** Whether the credential carries a scope; a restricted token stays restricted whatever its principal's roles. */
function hasScope(auth: AuthContext, required: string): boolean {
  return auth.scopes.includes("*") || auth.scopes.includes(required);
}

function okResult(payload: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
  };
}

function errResult(err: unknown) {
  const flg = toFlamingoError(err);
  return {
    isError: true,
    content: [{ type: "text" as const, text: JSON.stringify(flg.toEnvelope(), null, 2) }],
  };
}

export function createFlamingoMcpServer({ backend, auth }: CreateFlamingoMcpOptions): McpServer {
  const server = new McpServer({
    name: "flamingo",
    version: "0.1.0",
  });

  const wrap =
    <TArgs extends Record<string, unknown>>(
      toolName: string,
      fn: (args: TArgs) => Promise<unknown>,
    ) =>
    async (args: TArgs) => {
      try {
        const dbId = typeof args.databaseId === "string" ? args.databaseId : undefined;
        await backend.recordToolCall?.(auth, toolName, dbId);
        const result = await fn(args);
        return okResult(result);
      } catch (err) {
        return errResult(err);
      }
    };

  if (hasScope(auth, "org:read") || hasScope(auth, "tenant:read")) {
    server.registerTool(
      "org_overview",
      {
        title: "Org Overview",
        description:
          "Return compact summary of accessible databases, active quotas, registered agents, and IdPs for the active organization. Call this first to discover database IDs.",
        inputSchema: z.object({}),
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      },
      wrap("org_overview", () => backend.tenantOverview(auth)),
    );

    server.registerTool(
      "templates_list",
      {
        title: "List Templates",
        description:
          "Templates you can instantiate with database_create({ template }): your organization's templates plus featured public ones. Each has `orgId`, `databaseId`, `title`, `description`, `visibility`.",
        inputSchema: z.object({}),
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      },
      wrap("templates_list", () => backend.templatesList(auth)),
    );

    server.registerTool(
      "tenant_overview",
      {
        title: "Tenant Overview (Alias for org_overview)",
        description:
          "Legacy alias for org_overview. Returns databases, active quotas, registered agents, and IdPs.",
        inputSchema: z.object({}),
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      },
      wrap("tenant_overview", () => backend.tenantOverview(auth)),
    );
  }

  if (hasScope(auth, "db:manage")) {
    server.registerTool(
      "database_create",
      {
        title: "Create Database",
        description:
          "Provision a new isolated database in the organization. Pass `template` (a template slug such as `agent-board`, or `<orgId>/<databaseId>` from templates_list) to copy that template's rules, settings, documents and assets into it; `name` then defaults to the template's title. Pass your own `id` to make retries safe: an existing `id` returns that database unchanged.",
        inputSchema: z.object({
          name: z.string().min(1).max(64).optional(),
          id: z.string().min(1).max(64).optional(),
          template: z.string().min(1).optional(),
        }),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      },
      wrap("database_create", (args) => backend.databaseCreate(auth, args)),
    );

    server.registerTool(
      "database_template_set",
      {
        title: "Share Database as Template",
        description:
          "Mark a database you own/develop as a template for your organization (or pass `template: null` to stop sharing it). Members can then create copies with database_create({ template }).",
        inputSchema: z.object({
          databaseId: z.string().min(1),
          template: z
            .object({ title: z.string().min(1).max(120), description: z.string().max(2000).optional() })
            .nullable(),
        }),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      },
      wrap("database_template_set", (args) => backend.databaseTemplateSet(auth, args)),
    );

    server.registerTool(
      "database_delete",
      {
        title: "Delete Database",
        description:
          "Permanently delete a database and schedule R2 asset cleanup. Requires confirmDatabaseId matching databaseId.",
        inputSchema: z.object({
          databaseId: z.string().min(1),
          confirmDatabaseId: z.string().min(1),
        }),
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
      },
      wrap("database_delete", (args) => backend.databaseDelete(auth, args)),
    );

    server.registerTool(
      "database_checkpoint",
      {
        title: "Create PITR Checkpoint",
        description: "Capture a SQLite Point-In-Time Recovery bookmark before risky mutations or rule updates.",
        inputSchema: z.object({
          databaseId: z.string().min(1),
          label: z.string().max(128).optional(),
        }),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      },
      wrap("database_checkpoint", (args) => backend.databaseCheckpoint(auth, args)),
    );

    server.registerTool(
      "database_rollback",
      {
        title: "Rollback to Checkpoint",
        description: "Restore a DatabaseDO to a previously captured PITR checkpoint bookmark.",
        inputSchema: z.object({
          databaseId: z.string().min(1),
          checkpointId: z.string().min(1),
        }),
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
      },
      wrap("database_rollback", (args) => backend.databaseRollback(auth, args)),
    );
  }

  if (hasScope(auth, "rules:read")) {
    server.registerTool(
      "rules_get",
      {
        title: "Get Security Rules & Indexes",
        description:
          "Read the active Security Rules (source text plus its JSON AST), composite indexes, and unindexed fields.",
        inputSchema: z.object({
          databaseId: z.string().min(1),
        }),
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      },
      wrap("rules_get", (args) => backend.rulesGet(auth, args)),
    );

    server.registerTool(
      "rules_plan",
      {
        title: "Validate Security Rules",
        description:
          "Compile proposed Security Rules (source text or JSON AST) plus indexes without applying; returns diagnostics with line/column.",
        inputSchema: z.object({
          databaseId: z.string().min(1),
          bundle: DatabaseRulesBundleSchema,
        }),
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      },
      wrap("rules_plan", (args) => backend.rulesPlan(auth, args)),
    );

    server.registerTool(
      "rules_test",
      {
        title: "Simulate Security Rules",
        description:
          "Evaluate the active (or a draft) Security Rules for a method + document path with a simulated caller (`auth`: null = anonymous), stored `resource`, and `requestData`; returns allow/deny with the trace of evaluated allow statements.",
        inputSchema: RulesTestInputSchema.extend({
          databaseId: z.string().min(1),
        }),
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      },
      wrap("rules_test", (args) => backend.rulesTest(auth, args)),
    );

    server.registerTool(
      "security_audit",
      {
        title: "Security Audit",
        description:
          "Audit the active rules for compile errors, open writes, public reads, and writes gated only on `request.auth != null`.",
        inputSchema: z.object({
          databaseId: z.string().min(1),
        }),
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      },
      wrap("security_audit", (args) => backend.securityAudit(auth, args)),
    );
  }

  if (hasScope(auth, "rules:write")) {
    server.registerTool(
      "rules_apply",
      {
        title: "Apply Security Rules & Indexes",
        description:
          "Atomically apply versioned Security Rules (source text or JSON AST), composite indexes, and unindexed fields.",
        inputSchema: z.object({
          databaseId: z.string().min(1),
          bundle: DatabaseRulesBundleSchema,
          idempotencyKey: z.string().min(1).optional(),
        }),
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
      },
      wrap("rules_apply", (args) => backend.rulesApply(auth, args)),
    );
  }

  if (hasScope(auth, "data:read")) {
    server.registerTool(
      "records_query",
      {
        title: "Query Records",
        description:
          "Filter, full-text search, vector similarity search, sort, and cursor-paginate a collection, collection-group, or recursive subtree prefix (default limit 25, max 100).",
        inputSchema: z.object({
          databaseId: z.string().min(1),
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
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      },
      wrap("records_query", (args) =>
        backend.recordsQuery(auth, {
          databaseId: args.databaseId,
          query: {
            collection: args.collection,
            collectionGroup: args.collectionGroup,
            recursive: args.recursive,
            where: args.where,
            search: args.search,
            vector: args.vector,
            orderBy: args.orderBy,
            limit: args.limit,
            cursor: args.cursor,
            select: args.select,
            explain: args.explain,
          },
        }),
      ),
    );
  }

  if (hasScope(auth, "data:write")) {
    server.registerTool(
      "records_mutate",
      {
        title: "Mutate Records",
        description:
          "Execute 1..100 create/update/delete operations atomically with $inc/$addUnique/$remove/$asset/$ref and idempotencyKey.",
        inputSchema: z.object({
          databaseId: z.string().min(1),
          operations: z.array(BatchOperationSchema).min(1).max(100),
          idempotencyKey: z.string().min(1).optional(),
        }),
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
      },
      wrap("records_mutate", (args) => backend.recordsMutate(auth, args)),
    );
  }

  if (hasScope(auth, "sessions:write")) {
    server.registerTool(
      "sessions_manage",
      {
        title: "Manage Agent Sessions",
        description: "Create, inspect, close, or add/remove 0..N human participants on a first-class AgentSession.",
        inputSchema: z.object({
          databaseId: z.string().min(1),
          action: z.enum(["create", "get", "add_participant", "remove_participant", "close"]),
          sessionId: z.string().min(1).optional(),
          agentId: z.string().min(1).optional(),
          participants: z.array(z.string().min(1)).optional(),
          participantId: z.string().min(1).optional(),
          metadata: z.record(z.string(), z.unknown()).optional(),
        }),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      },
      wrap("sessions_manage", (args) => backend.sessionsManage(auth, args)),
    );
  }

  if (hasScope(auth, "data:read")) {
    server.registerTool(
      "assets_read_text",
      {
        title: "Read / Search Text Asset",
        description:
          "Read a line range or search substring matches inside a text-based $asset field on a record (e.g. HTML/JS/CSS/JSON/Markdown in flamingo:pages) without downloading the whole file.",
        inputSchema: z.object({
          databaseId: z.string().min(1),
          path: z.string().min(1),
          field: z.string().min(1).default("asset"),
          startLine: z.number().int().min(1).optional(),
          endLine: z.number().int().min(1).optional(),
          query: z.string().min(1).max(200).optional(),
          caseSensitive: z.boolean().optional(),
        }),
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      },
      wrap("assets_read_text", (args) => backend.assetsReadText(auth, args)),
    );
  }

  if (hasScope(auth, "assets:write")) {
    server.registerTool(
      "assets_upload",
      {
        title: "Upload or Presign Asset",
        description:
          "Upload small artifacts (<1 MiB via contentBase64) in one step, or mint a 2-phase presigned R2 PUT URL for larger files.",
        inputSchema: z.object({
          databaseId: z.string().min(1),
          filename: z.string().min(1),
          mimeType: z.string().min(1),
          sizeBytes: z.number().int().positive().optional(),
          sha256: z.string().optional(),
          contentBase64: z.string().optional(),
        }),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      },
      wrap("assets_upload", (args) => backend.assetsUpload(auth, args)),
    );

    if (hasScope(auth, "data:write")) {
      server.registerTool(
        "assets_edit",
        {
          title: "Partial Edit Text Asset (Find/Replace)",
          description:
            "Atomically apply one or more exact find/replace edits to a text-based $asset field on a record (uploads/deduplicates the new R2 object and updates the record's $asset pointer in one step).",
          inputSchema: z.object({
            databaseId: z.string().min(1),
            path: z.string().min(1),
            field: z.string().min(1).default("asset"),
            edits: z.array(AssetTextEditSchema).min(1).max(100),
            ifVersion: z.number().int().positive().optional(),
          }),
          annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
        },
        wrap("assets_edit", (args) => backend.assetsEdit(auth, args)),
      );
    }
  }

  if (hasScope(auth, "data:read")) {
    server.registerTool(
      "apis_list",
      {
        title: "List Outside APIs",
        description:
          "List the outside APIs installed in a database's flamingo:apis collection (secrets show as { $secret: true, hint }), and whether each OAuth API is connected for you.",
        inputSchema: z.object({ databaseId: z.string().min(1) }),
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      },
      wrap("apis_list", (args) => backend.apisList(auth, args)),
    );
  }

  if (hasScope(auth, "db:manage")) {
    server.registerTool(
      "apis_install",
      {
        title: "Install Outside API for Pages",
        description: [
          "Install (or replace) an outside API that the database's hosted pages may call with site.fetch(url): Flamingo adds the credential, pages never see it.",
          "`api.hosts`: exact hostnames (e.g. api.github.com). `api.paths`/`api.methods`: allowlists.",
          "`api.auth`: { type: 'none' } | { type: 'headers', headers: { Authorization: { $secret: 'Bearer …' } }, query: {} } | { type: 'oauth2', preset: 'github' | 'google' | 'slack' (or authorizeUrl + tokenUrl), clientId, clientSecret: { $secret: '…' } | null, scopes: [], tokens: 'viewer' (each viewer connects their own account) | 'installer' (one shared account) }.",
          "Secrets: pass { $secret: '<value>' } only if you already hold the value; otherwise set it to null and call secrets_request so a person types it.",
          "OAuth: register the returned callbackUrl with the provider. Viewers connect from the page with site.apis.connect(id).",
          "Only database owners/developers may call an API until the rules allow others: match /flamingo:apis/{api} { allow invoke: if request.auth != null; }.",
        ].join(" "),
        inputSchema: z.object({
          databaseId: z.string().min(1),
          id: z
            .string()
            .regex(/^[a-zA-Z0-9_-]{1,64}$/)
            .describe("Document ID in flamingo:apis, e.g. 'github'."),
          api: PageApiSchema,
        }),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      },
      wrap("apis_install", (args) => backend.apisInstall(auth, args)),
    );

    server.registerTool(
      "apis_remove",
      {
        title: "Remove Outside API",
        description: "Uninstall an outside API from flamingo:apis, deleting its secrets and every OAuth connection to it.",
        inputSchema: z.object({ databaseId: z.string().min(1), id: z.string().min(1) }),
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
      },
      wrap("apis_remove", (args) => backend.apisRemove(auth, args)),
    );

    server.registerTool(
      "secrets_request",
      {
        title: "Ask a Person for a Secret",
        description:
          "Get a one-time link (valid 1 hour) where a database owner types a secret (API key, OAuth client secret) into a document field, e.g. path 'flamingo:apis/github', field 'auth.clientSecret'. The value never passes through you; check apis_list for { $secret: true } afterwards.",
        inputSchema: z.object({
          databaseId: z.string().min(1),
          path: z.string().min(1),
          field: z.string().min(1),
          label: z.string().max(200).optional(),
        }),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      },
      wrap("secrets_request", (args) => backend.secretsRequest(auth, args)),
    );
  }

  if (hasScope(auth, "data:write")) {
    server.registerTool(
      "apis_fetch",
      {
        title: "Call Outside API",
        description:
          "Send an HTTP request to an installed outside API as yourself (Flamingo adds the credential), e.g. to check an installation. Returns status, headers and up to 64 KiB of body text.",
        inputSchema: z.object({
          databaseId: z.string().min(1),
          url: z.string().url(),
          method: z.enum(PAGE_API_METHODS).default("GET"),
          headers: z.record(z.string(), z.string()).optional(),
          body: z.string().optional(),
        }),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      },
      wrap("apis_fetch", (args) => backend.apisFetch(auth, args)),
    );
  }

  if (hasScope(auth, "billing:read")) {
    server.registerTool(
      "usage_report",
      {
        title: "Usage & Quota Report",
        description: "Inspect op.read/op.write/op.delete/rt.event/asset/mcp usage and remaining tenant quotas.",
        inputSchema: z.object({
          databaseId: z.string().min(1).optional(),
        }),
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      },
      wrap("usage_report", (args) => backend.usageReport(auth, args)),
    );
  }

  server.registerTool(
    "docs_get",
    {
      title: "Read Flamingo Docs",
      description:
        "Fetch concise Flamingo developer & agent documentation by slug (llms, getting-started, build-an-agent-board, backing-end-user-agents, mcp, auth-and-permissions, hosted-sites, data-model, assets, realtime, client-sdk, page-apis, errors).",
      inputSchema: z.object({
        slug: z.enum([
          "llms",
          "getting-started",
          "build-an-agent-board",
          "backing-end-user-agents",
          "mcp",
          "auth-and-permissions",
          "hosted-sites",
          "data-model",
          "assets",
          "realtime",
          "client-sdk",
          "page-apis",
          "errors",
        ]),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    wrap("docs_get", (args) => backend.docsGet(args.slug)),
  );

  return server;
}
