import { z } from "zod";
import {
  AssetTextEditSchema,
  AuditLogQuerySchema,
  BatchOperationSchema,
  DatabaseFolderNameSchema,
  DatabaseNameSchema,
  DatabaseRulesBundleSchema,
  FlamingoError,
  FullTextSearchSchema,
  LiveQueryEventTypeSchema,
  LogsQuerySchema,
  LogsWatchSchema,
  OrderByClauseSchema,
  OrgEncryptionSetInputSchema,
  OrgThemeInputSchema,
  PAGE_API_METHODS,
  PageApiSchema,
  PREVIEW_DEVICE_PRESETS,
  QueryWhereSchema,
  RESERVED_PAGES_COLLECTION,
  RESTORE_WINDOW_DAYS,
  RulesTestInputSchema,
  VectorSearchSchema,
} from "@flamingo/protocol";
import { assertCanManageEncryption } from "./backend.ts";
import { defineCommand } from "./command.ts";

const databaseId = z.string().min(1);

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true } as const;

/** When a mutation writes to `flamingo:pages`, pick an HTML route to suggest for `pages_preview`. */
function suggestedPreviewRoute(operations: readonly z.output<typeof BatchOperationSchema>[]): string | null {
  let touchedPage = false;
  let htmlRoute: string | null = null;
  for (const op of operations) {
    const isPage =
      (op.op === "create" && op.collection === RESERVED_PAGES_COLLECTION) ||
      (op.op === "update" && op.path.startsWith(`${RESERVED_PAGES_COLLECTION}/`));
    if (!isPage) continue;
    touchedPage = true;
    const data = op.data as Record<string, unknown> | undefined;
    const route = typeof data?.route === "string" && data.route.startsWith("/") ? data.route : null;
    const ct = typeof data?.contentType === "string" ? data.contentType.toLowerCase() : "";
    if (route && (ct.includes("text/html") || route === "/" || route.endsWith(".html"))) {
      htmlRoute ??= route === "/index.html" ? "/" : route;
    }
  }
  return touchedPage ? (htmlRoute ?? "/") : null;
}

/** Every Flamingo command, in the order entrypoints list them. */
export const FLAMINGO_COMMANDS = [
  defineCommand({
    name: "org_overview",
    title: "Org Overview",
    description:
      "Return compact summary of accessible databases, shared folders, active quotas, registered agents, and IdPs for the active organization. Call this first to discover database and folder IDs.",
    requiredScopes: ["org:read"],
    input: z.object({}),
    annotations: READ_ONLY,
    run: (backend, auth) => backend.orgOverview(auth),
  }),

  defineCommand({
    name: "org_audit_log",
    title: "Organization Audit Log",
    description:
      "Query the immutable organization audit log (newest first): database create/rename/move/delete, folder create/rename/delete, template sharing, theme updates, API keys, and agent registrations, with actor/agent attribution and cursor pagination.",
    requiredScopes: ["org:read"],
    input: AuditLogQuerySchema,
    annotations: READ_ONLY,
    run: (backend, auth, input) => backend.orgAuditLog(auth, input),
  }),

  defineCommand({
    name: "org_theme_get",
    title: "Get Organization Page Theme",
    description:
      "Return the effective styling for hosted pages (`flamingo:pages`) in this organization: resolved `:root` CSS variables (Flamingo defaults merged with any org overrides), appearance, fonts URL, stylesheets, org design guidelines, and page layout/theme guidance (keep `html`, `body`, and outer wrappers transparent so pages fit custom org styles). Call this before authoring hosted pages.",
    requiredScopes: ["org:read"],
    input: z.object({}),
    annotations: READ_ONLY,
    run: (backend, auth) => backend.orgThemeGet(auth),
  }),

  defineCommand({
    name: "org_theme_set",
    title: "Set Organization Page Theme",
    description:
      "Customize styling for all hosted pages (`flamingo:pages`) in this organization (appearance, `:root` color overrides, fonts/googleFonts, radius, `/npm/<pkg>@<ver>/<file>.css` token stylesheets, optional customCss, and agent guidelines), or pass `theme: null` to reset to native Flamingo styling. Requires the organization `admin` role.",
    requiredScopes: ["org:manage"],
    input: z.object({
      theme: OrgThemeInputSchema.nullable(),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    run: (backend, auth, input) => backend.orgThemeSet(auth, input),
  }),

  defineCommand({
    name: "org_encryption_get",
    title: "Get Organization Encryption Key",
    description:
      "Show which key wraps the data keys of this organization's databases (every database's data is encrypted under its own data key): `provider` 'platform' (Flamingo-managed, the default) or 'aws-kms' (your own AWS KMS key: `keyRef`, `roleArn`, `region`, `audience`), its `status` ('rewrapping' while databases move to it, with `rewrap.pending`; 'encrypting' while databases created before every database was encrypted re-encrypt the data they stored in plaintext, with `dataEncryption.pending` and each database's `remainingRows`, counting each file still to re-encrypt as one), `lastVerifiedAt` and `lastError`. `trust` holds the values for your IAM role's trust policy (`issuer` = Flamingo's OIDC issuer, `subject` = `org:<orgId>`, `audience`), available before you set a key. Never returns key material.",
    requiredScopes: ["org:read"],
    input: z.object({}),
    annotations: READ_ONLY,
    run: (backend, auth) => backend.orgEncryptionGet(auth),
  }),

  defineCommand({
    name: "org_encryption_set",
    title: "Set Organization Encryption Key",
    description:
      "Protect this organization's databases with your own AWS KMS key (customer-managed key): pass `keyArn` (a key ARN, not an alias), `roleArn` (an IAM role trusting Flamingo's OIDC issuer for subject `org:<orgId>`; see org_encryption_get `trust`), optional `audience` (default 'sts.amazonaws.com'). Flamingo first proves the setup works with an encrypt + decrypt round trip through the key and saves nothing if it fails (ENCRYPTION_KEY_ACCESS_DENIED / ENCRYPTION_KEY_UNAVAILABLE explain why). Then every database's data key is rewrapped by the new key in the background (the data, always encrypted under the data key, is not re-encrypted). Requires the organization `admin` role. Setup steps: docs `encryption`.",
    requiredScopes: ["org:manage"],
    authorize: assertCanManageEncryption,
    input: OrgEncryptionSetInputSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    run: (backend, auth, input) => backend.orgEncryptionSet(auth, input),
  }),

  defineCommand({
    name: "org_encryption_remove",
    title: "Remove Organization Encryption Key",
    description:
      "Stop using your own KMS key: every database's data key is rewrapped by Flamingo's platform key in the background, and its data stays encrypted (the old key must stay usable until org_encryption_get shows `status: 'active'`). Requires the organization `admin` role.",
    requiredScopes: ["org:manage"],
    authorize: assertCanManageEncryption,
    input: z.object({}),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    run: (backend, auth) => backend.orgEncryptionRemove(auth),
  }),

  defineCommand({
    name: "templates_list",
    title: "List Templates",
    description:
      "Templates you can instantiate with database_create({ template }): your organization's templates plus featured public ones. Each has `orgId`, `databaseId`, `title`, `description`, `visibility`.",
    requiredScopes: ["org:read"],
    input: z.object({}),
    annotations: READ_ONLY,
    run: (backend, auth) => backend.templatesList(auth),
  }),

  defineCommand({
    name: "database_create",
    title: "Create Database",
    description:
      "Provision a new isolated database in the organization. Pass `template` (a template slug such as `agent-board`, or `<orgId>/<databaseId>` from templates_list) to copy that template's rules, settings, documents and assets into it; `name` then defaults to the template's title. Pass `folderId` to place the database directly in a shared folder from org_overview. Pass `extensions` (e.g. `[\"comments\"]` or release tarball URLs) to mount site extensions on creation. Pass your own `id` to make retries safe: an existing `id` returns that database unchanged.",
    requiredScopes: ["db:manage"],
    input: z.object({
      name: z.string().min(1).max(64).optional(),
      id: z.string().min(1).max(64).optional(),
      template: z.string().min(1).optional(),
      folderId: z.string().min(1).optional(),
      extensions: z.array(z.string().min(1)).optional(),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    run: (backend, auth, input) => backend.databaseCreate(auth, input),
  }),

  defineCommand({
    name: "database_clone",
    title: "Clone Database",
    description:
      "Copy a database you own/develop into a new database in the same organization that you own: its Security Rules and index settings, documents, files ($asset), and installed extensions. Secrets (re-enter them with secrets_request) and $identity values are bound to the source and are not copied, nor are its roles, sessions, checkpoints or audit log. `name` defaults to '<source name> (copy)' and `folderId` to the source's folder (null = Unfiled). Pass your own `id` to make retries safe: an existing `id` returns that database unchanged.",
    requiredScopes: ["db:manage"],
    input: z.object({
      databaseId,
      name: DatabaseNameSchema.optional(),
      id: z.string().min(1).max(64).optional(),
      folderId: z.string().min(1).nullable().optional(),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    run: (backend, auth, input) => backend.databaseClone(auth, input),
  }),

  defineCommand({
    name: "database_rename",
    title: "Rename Database",
    description: "Rename a database in the organization (1–64 characters).",
    requiredScopes: ["db:manage"],
    input: z.object({
      databaseId,
      name: DatabaseNameSchema,
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    run: (backend, auth, input) => backend.databaseRename(auth, input),
  }),

  defineCommand({
    name: "database_summary",
    title: "Summarize Database Contents",
    description:
      "Inspect a database's metadata and contents at a glance: name, folder, collections with document counts and last-updated timestamps, hosted page routes, installed API IDs, asset count/bytes, rules version, extensions, and template status. Useful when organizing or auditing databases.",
    requiredScopes: ["org:read"],
    input: z.object({
      databaseId,
    }),
    annotations: READ_ONLY,
    run: (backend, auth, input) => backend.databaseSummary(auth, input),
  }),

  defineCommand({
    name: "database_audit_log",
    title: "Database Audit Log",
    description:
      "Query a database's sharded control-plane audit log (newest first): database create/rename/move, template changes, Security Rules applies, extensions, role changes, PITR checkpoints/rollbacks, hosted page publishes/deletes (`flamingo:pages`), and installed API changes (`flamingo:apis`). Excludes ordinary data-plane record CRUD.",
    requiredScopes: ["org:read"],
    input: AuditLogQuerySchema.extend({
      databaseId,
    }),
    annotations: READ_ONLY,
    run: (backend, auth, input) => backend.databaseAuditLog(auth, input),
  }),

  defineCommand({
    name: "logs_query",
    title: "Query Database Logs",
    description:
      "Read a database's log, newest first: console output and uncaught errors of its hosted pages (`source: 'page'`, as viewers use the site), calls against it that failed (`'request'`: rule denials, invalid queries, quota, version conflicts — from MCP, RPC, HTTP and pages), and outside API calls that were refused or failed upstream (`'api'`). Filter by `minLevel`, `sources`, `search` text and `since`; page back with `beforeSeq: previous.nextBeforeSeq`. Owners/developers only. Kept 7 days (newest 10,000 entries).",
    requiredScopes: ["data:read"],
    input: LogsQuerySchema.extend({ databaseId }),
    annotations: READ_ONLY,
    run: (backend, auth, input) => backend.logsQuery(auth, input),
  }),

  defineCommand({
    name: "logs_watch",
    title: "Follow Database Logs",
    description:
      "Long-poll a database's log (see logs_query): returns entries after `afterSeq` (oldest first), waiting up to `timeoutMs` (default 15000, max 30000) for the first matching one. Pass `afterSeq: previous.lastSeq` on each next call to follow the log without gaps; omit it to wait for new entries only. Filter by `minLevel` and `sources`. Owners/developers only.",
    requiredScopes: ["data:read"],
    input: LogsWatchSchema.extend({ databaseId }),
    annotations: READ_ONLY,
    run: (backend, auth, input) => backend.logsWatch(auth, input),
  }),

  defineCommand({
    name: "database_move",
    title: "Move Database(s) to Folder",
    description:
      "Assign one database (`databaseId`) or multiple databases (`databaseIds`, up to 100) to a shared organization folder (`folderId`), or pass `folderId: null` (or omit it) to move back to Unfiled.",
    requiredScopes: ["db:manage"],
    input: z.object({
      databaseId: z.string().min(1).optional(),
      databaseIds: z.array(z.string().min(1)).min(1).max(100).optional(),
      folderId: z.string().nullable().optional(),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    run: async (backend, auth, input): Promise<unknown> => {
      const normalized = typeof input.folderId === "string" ? input.folderId.trim() || null : null;
      if (input.databaseIds && input.databaseIds.length > 0) {
        return backend.databaseMoveMany(auth, {
          databaseIds: input.databaseIds,
          folderId: normalized,
        });
      }
      if (!input.databaseId) {
        throw new FlamingoError(
          "INVALID_QUERY",
          "Provide either 'databaseId' or 'databaseIds' to move databases.",
        );
      }
      return backend.databaseMove(auth, { databaseId: input.databaseId, folderId: normalized });
    },
  }),

  defineCommand({
    name: "folders_create",
    title: "Create Database Folder",
    description:
      "Create a shared organization folder for grouping databases (one-level hierarchy; names are unique case-insensitively within the org).",
    requiredScopes: ["db:manage"],
    input: z.object({
      name: DatabaseFolderNameSchema,
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    run: (backend, auth, input) => backend.folderCreate(auth, { name: input.name }),
  }),

  defineCommand({
    name: "folders_rename",
    title: "Rename Database Folder",
    description: "Rename a shared organization folder.",
    requiredScopes: ["db:manage"],
    input: z.object({
      folderId: z.string().min(1),
      name: DatabaseFolderNameSchema,
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    run: (backend, auth, input) => backend.folderRename(auth, { folderId: input.folderId, name: input.name }),
  }),

  defineCommand({
    name: "folders_delete",
    title: "Delete Database Folder",
    description:
      "Delete a shared organization folder. Databases inside the folder are NOT deleted—they are moved back to Unfiled.",
    requiredScopes: ["db:manage"],
    input: z.object({
      folderId: z.string().min(1),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    run: (backend, auth, input) => backend.folderDelete(auth, { folderId: input.folderId }),
  }),

  defineCommand({
    name: "extensions_list",
    title: "List Site Extensions",
    description:
      "List installed site extensions (database-scoped and org-wide) along with their namespaces (`ext:<id>`), permissions, and `agentGuide` markdown, plus any featured release catalog entries. Pass `databaseId` for a database's effective extensions, or omit for org-wide extensions.",
    requiredScopes: [["org:read", "data:read"]],
    input: z.object({
      databaseId: databaseId.optional(),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    run: (backend, auth, input) => backend.extensionsList(auth, input),
  }),

  defineCommand({
    name: "extensions_install",
    title: "Install Site Extension",
    description:
      "Install a deployable Flamingo extension artifact (`.tar.gz` release URL or featured slug such as `comments`) on a database (`scope: 'database'`) or organization-wide (`scope: 'org'`, requires org admin). Unpacks static UI assets into R2 by SHA-256 and enforces the extension's `ext:<id>` Security Rules.",
    requiredScopes: ["db:manage"],
    input: z.object({
      databaseId: databaseId.optional(),
      scope: z.enum(["database", "org"]).optional(),
      source: z.string().min(1).describe("Featured extension slug (e.g. 'comments') or https:// .tar.gz release URL"),
      sha256: z.string().min(16).max(128).optional().describe("Optional expected SHA-256 hex digest of the tarball"),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    run: (backend, auth, input) => backend.extensionsInstall(auth, input),
  }),

  defineCommand({
    name: "extensions_remove",
    title: "Remove Site Extension",
    description: "Uninstall a site extension by ID from a database or organization.",
    requiredScopes: ["db:manage"],
    input: z.object({
      databaseId: databaseId.optional(),
      scope: z.enum(["database", "org"]).optional(),
      extensionId: z.string().min(1),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    run: (backend, auth, input) => backend.extensionsRemove(auth, input),
  }),

  defineCommand({
    name: "database_template_set",
    title: "Share Database as Template",
    description:
      "Mark a database you own/develop as a template for your organization (or pass `template: null` to stop sharing it). Members can then create copies with database_create({ template }). Sharing a database whose data key the organization's own KMS key wraps returns a `notice`: copies receive its contents decrypted and encrypt them under their own keys (a public template's copies in other organizations under keys outside your key's control).",
    requiredScopes: ["db:manage"],
    input: z.object({
      databaseId,
      template: z
        .object({ title: z.string().min(1).max(120), description: z.string().max(2000).optional() })
        .nullable(),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    run: (backend, auth, input) => backend.databaseTemplateSet(auth, input),
  }),

  defineCommand({
    name: "database_delete",
    title: "Delete Database",
    description:
      "Permanently delete a database and schedule R2 asset cleanup. Requires confirmDatabaseId matching databaseId.",
    requiredScopes: ["db:manage"],
    input: z.object({
      databaseId,
      confirmDatabaseId: z.string().min(1),
    }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    run: (backend, auth, input) => backend.databaseDelete(auth, input),
  }),

  defineCommand({
    name: "database_checkpoint",
    title: "Create PITR Checkpoint",
    description: "Capture a SQLite Point-In-Time Recovery bookmark before risky mutations or rule updates.",
    requiredScopes: ["db:manage"],
    input: z.object({
      databaseId,
      label: z.string().max(128).optional(),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    run: (backend, auth, input) => backend.databaseCheckpoint(auth, input),
  }),

  defineCommand({
    name: "database_rollback",
    title: "Rollback to Checkpoint",
    description:
      `Restore a DatabaseDO to a previously captured PITR checkpoint bookmark, taken at most ${RESTORE_WINDOW_DAYS} days ago: its documents, rules, roles and other SQLite state. Files are not rolled back, and need not be: a file no record references any longer is kept for those ${RESTORE_WINDOW_DAYS} days, so the files restored records reference are still there. A checkpoint taken before the database's data was fully encrypted (a database created before every database was encrypted, until it has re-encrypted what it stored in plaintext) cannot be restored: it would bring its data back unencrypted, or name files deleted since.`,
    requiredScopes: ["db:manage"],
    input: z.object({
      databaseId,
      checkpointId: z.string().min(1),
    }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    run: (backend, auth, input) => backend.databaseRollback(auth, input),
  }),

  defineCommand({
    name: "rules_get",
    title: "Get Security Rules & Indexes",
    description:
      "Read the active Security Rules (source text plus its JSON AST) and field settings: composite indexes, indexedFields (equality indexes), fullTextFields, and vectorFields. `fullTextEncryption` lists the fullTextFields entries stored unencrypted for search (each marked `unencrypted: true`), and what Flamingo marked or removed itself when the database started encrypting.",
    requiredScopes: ["rules:read"],
    input: z.object({ databaseId }),
    annotations: READ_ONLY,
    run: (backend, auth, input) => backend.rulesGet(auth, input),
  }),

  defineCommand({
    name: "rules_plan",
    title: "Validate Security Rules",
    description:
      "Compile proposed Security Rules (source text or JSON AST) plus field settings without applying; returns diagnostics with line/column (invalid indexedFields paths included). A fullTextFields entry without `unencrypted: true` is a diagnostic (every database encrypts its data, and the full-text index stores its fields' text unencrypted), and `fullTextEncryption` names the fields the bundle would store unencrypted for search.",
    requiredScopes: ["rules:read"],
    input: z.object({
      databaseId,
      bundle: DatabaseRulesBundleSchema,
    }),
    annotations: READ_ONLY,
    run: (backend, auth, input) => backend.rulesPlan(auth, input),
  }),

  defineCommand({
    name: "rules_test",
    title: "Simulate Security Rules",
    description:
      "Evaluate the active (or a draft) Security Rules for a method + document path with a simulated signed-in organization member (`auth` omitted = caller), stored `resource`, and `requestData`; returns allow/deny with the trace of evaluated allow statements.",
    requiredScopes: ["rules:read"],
    input: RulesTestInputSchema.extend({ databaseId }),
    annotations: READ_ONLY,
    run: (backend, auth, input) => backend.rulesTest(auth, input),
  }),

  defineCommand({
    name: "roles_list",
    title: "List Database Roles",
    description:
      "List all database-scoped roles granted to principals (users or agents) in this database. Exposed to Security Rules under `request.auth.token.flamingo.roles`.",
    requiredScopes: ["rules:read"],
    input: z.object({ databaseId }),
    annotations: READ_ONLY,
    run: (backend, auth, input) => backend.rolesList(auth, input),
  }),

  defineCommand({
    name: "roles_set",
    title: "Set Database Roles",
    description:
      "Grant or replace database-scoped roles (e.g. `['approver']`, `['editor']`, `['developer']`, or `[]` to clear) for a principal (`usr_...` or `agt_...`) in this database.",
    requiredScopes: ["rules:write"],
    input: z.object({
      databaseId,
      principalId: z.string().min(1).describe("Target user or agent ID (e.g. 'usr_...' or 'agt_...')."),
      roles: z
        .array(z.string().min(1))
        .describe("Database-scoped roles to assign (replaces existing roles; pass [] to revoke all)."),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    run: (backend, auth, input) => backend.rolesSet(auth, input),
  }),

  defineCommand({
    name: "security_audit",
    title: "Security Audit",
    description:
      "Audit the active rules for compile errors, overly broad writes (unconditional or gated only on `request.auth != null`), and empty rulesets.",
    requiredScopes: ["rules:read"],
    input: z.object({ databaseId }),
    annotations: READ_ONLY,
    run: (backend, auth, input) => backend.securityAudit(auth, input),
  }),

  defineCommand({
    name: "rules_apply",
    title: "Apply Security Rules & Indexes",
    description:
      "Atomically apply versioned Security Rules (source text or JSON AST) and field settings. Nothing is equality-indexed unless declared in `indexedFields` ([{ match: 'tasks/{taskId}', fields: ['status', 'address.city'] }]); existing documents are re-indexed when field settings change. Full-text search uses `fullTextFields` ([{ match, fields, unencrypted: true }]): every entry needs `unencrypted: true` (its fields are stored unencrypted for search, reported in the result's `fullTextEncryption`).",
    requiredScopes: ["rules:write"],
    input: z.object({
      databaseId,
      bundle: DatabaseRulesBundleSchema,
      idempotencyKey: z.string().min(1).optional(),
    }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    run: (backend, auth, input) => backend.rulesApply(auth, input),
  }),

  defineCommand({
    name: "records_query",
    title: "Query Records",
    description:
      "Filter, full-text search, vector similarity search, sort, and cursor-paginate a collection, collection-group, or recursive subtree prefix (default limit 25, max 100). A query reads at most 5000 candidate documents holding at most 16 MiB: an equality filter on an `indexedFields` field (or on `id`) narrows them, otherwise the whole scope is scanned; more fails with SCAN_LIMIT_EXCEEDED (details.reason says which limit), whose details.suggestedIndexedFields is ready for rules_apply; over 16 MiB, moving large values into files also helps. `search` covers the `fullTextFields` entries' fields and fails with a hint when it names a field no entry covering the scope declares.",
    requiredScopes: ["data:read"],
    input: z.object({
      databaseId,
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
    run: (backend, auth, { databaseId, ...query }) => backend.recordsQuery(auth, { databaseId, query }),
  }),

  defineCommand({
    name: "records_watch",
    title: "Watch / Long-Poll Records",
    description: [
      "Long-poll a collection, collection-group (`collectionGroup: true`), or recursive subtree (`recursive: true`, use `'*'` for the whole database) for up to `timeoutMs` (default 15000, max 30000).",
      "With `returnOnFirst: true` (default), returns immediately if initial matching records exist (when `includeInitial: true` and no `events` filter) or as soon as the first matching live change (`create`/`update`/`delete`/`enter`/`leave`) arrives.",
      "Pass `afterSeq: previous.lastSeq` on subsequent calls for gapless catch-up + long-polling without re-fetching a full snapshot, or set `includeInitial: false` to wait only for new changes.",
      "Set `returnOnFirst: false` to collect up to `maxEvents` changes across the full `timeoutMs` window.",
    ].join(" "),
    requiredScopes: ["data:read"],
    input: z.object({
      databaseId,
      collection: z.string().min(1),
      collectionGroup: z.boolean().default(false),
      recursive: z.boolean().default(false),
      where: QueryWhereSchema.optional(),
      orderBy: z.array(OrderByClauseSchema).max(4).optional(),
      limit: z.number().int().min(1).max(100).default(50),
      includeInitial: z.boolean().optional(),
      afterSeq: z.number().int().nonnegative().optional(),
      events: z.array(LiveQueryEventTypeSchema).min(1).optional(),
      timeoutMs: z.number().int().min(0).max(30_000).default(15_000),
      returnOnFirst: z.boolean().default(true),
      maxEvents: z.number().int().min(1).max(100).default(50),
    }),
    annotations: READ_ONLY,
    run: (backend, auth, { databaseId, ...watch }) => backend.recordsWatch(auth, { databaseId, watch }),
  }),

  defineCommand({
    name: "records_mutate",
    title: "Mutate Records",
    description:
      "Execute 1..100 create/update/delete operations atomically with $inc/$addUnique/$remove/$asset/$ref and idempotencyKey.",
    requiredScopes: ["data:write"],
    input: z.object({
      databaseId,
      operations: z.array(BatchOperationSchema).min(1).max(100),
      idempotencyKey: z.string().min(1).optional(),
      ignoreHtmlErrors: z
        .boolean()
        .optional()
        .describe("Override HTML lint/validation errors when writing HTML pages to flamingo:pages."),
    }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    run: async (backend, auth, input) => {
      const res = await backend.recordsMutate(auth, input);
      const route = suggestedPreviewRoute(input.operations);
      return route
        ? {
            ...res,
            next: `Call pages_preview({ databaseId: "${input.databaseId}", route: "${route}" }) (and device: "mobile") to visually inspect the rendered screenshot and check for console/network errors before sharing.`,
          }
        : res;
    },
  }),

  defineCommand({
    name: "sessions_manage",
    title: "Manage Agent Sessions",
    description: "Create, inspect, close, or add/remove 0..N human participants on a first-class AgentSession.",
    requiredScopes: ["sessions:write"],
    input: z.object({
      databaseId,
      action: z.enum(["create", "get", "add_participant", "remove_participant", "close"]),
      sessionId: z.string().min(1).optional(),
      agentId: z.string().min(1).optional(),
      participants: z.array(z.string().min(1)).optional(),
      participantId: z.string().min(1).optional(),
      metadata: z.record(z.string(), z.unknown()).optional(),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    run: (backend, auth, input) => backend.sessionsManage(auth, input),
  }),

  defineCommand({
    name: "assets_read_text",
    title: "Read / Search Text Asset",
    description:
      "Read a line range or search substring matches inside a text-based $asset field on a record (e.g. HTML/JS/CSS/JSON/Markdown in flamingo:pages) without downloading the whole file.",
    requiredScopes: ["data:read"],
    input: z.object({
      databaseId,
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
    name: "assets_upload",
    title: "Upload Asset",
    description:
      "Upload small artifacts (<1 MiB via contentBase64) in one step, or (with sizeBytes, up to 5 GiB) mint a 2-phase upload intent for larger files: PUT the file to its uploadUrl with uploadHeaders, or, when it returns `multipart` instead, PUT each part to its url, then POST to multipart.complete.url (the flamingo CLI's `assets put` does this for local files).",
    requiredScopes: ["assets:write"],
    input: z.object({
      databaseId,
      filename: z.string().min(1),
      mimeType: z.string().min(1),
      sizeBytes: z.number().int().positive().optional(),
      contentBase64: z.string().optional(),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    run: (backend, auth, input) => backend.assetsUpload(auth, input),
  }),

  defineCommand({
    name: "assets_edit",
    title: "Partial Edit Text Asset (Find/Replace)",
    description:
      "Atomically apply one or more exact find/replace edits to a text-based $asset field on a record (stores the edited text as a new file and updates the record's $asset pointer in one step).",
    requiredScopes: ["assets:write", "data:write"],
    input: z.object({
      databaseId,
      path: z.string().min(1),
      field: z.string().min(1).default("asset"),
      edits: z.array(AssetTextEditSchema).min(1).max(100),
      ifVersion: z.number().int().positive().optional(),
      ignoreHtmlErrors: z
        .boolean()
        .optional()
        .describe("Override HTML lint/validation errors when partially editing an HTML page asset."),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    run: async (backend, auth, input) => {
      const res = await backend.assetsEdit(auth, input);
      if (
        input.path.startsWith(`${RESERVED_PAGES_COLLECTION}/`) &&
        res !== null &&
        typeof res === "object" &&
        !Array.isArray(res)
      ) {
        return {
          ...res,
          next: `Call pages_preview({ databaseId: "${input.databaseId}", route: "/" }) (and device: "mobile") to visually verify your edit and check for console/network errors before sharing.`,
        };
      }
      return res;
    },
  }),

  defineCommand({
    name: "apis_list",
    title: "List Outside APIs",
    description:
      "List the outside APIs installed in a database's flamingo:apis collection (secrets show as { $secret: true, hint }), and whether each OAuth API is connected for you.",
    requiredScopes: ["data:read"],
    input: z.object({ databaseId }),
    annotations: READ_ONLY,
    run: (backend, auth, input) => backend.apisList(auth, input),
  }),

  defineCommand({
    name: "apis_install",
    title: "Install Outside API for Pages",
    description: [
      "Install (or replace) an outside API that the database's hosted pages may call with site.fetch(url): Flamingo adds the credential, pages never see it.",
      "`api.hosts`: exact hostnames (e.g. api.github.com). `api.paths`/`api.methods`: allowlists.",
      "`api.auth`: { type: 'none' } | { type: 'headers', headers: { Authorization: { $secret: 'Bearer …' } }, query: {} } | { type: 'oauth2', preset: 'github' | 'google' | 'slack' (or authorizeUrl + tokenUrl), clientId, clientSecret: { $secret: '…' } | null, scopes: [], tokens: 'viewer' (each viewer connects their own account) | 'installer' (one shared account) }.",
      "Secrets: pass { $secret: '<value>' } only if you already hold the value; otherwise set it to null and call secrets_request so a person types it.",
      "OAuth: register the returned callbackUrl with the provider. Viewers connect from the page with site.apis.connect(id).",
      "Only database owners/developers may call an API until the rules allow others: match /flamingo:apis/{api} { allow invoke: if request.auth != null; }.",
    ].join(" "),
    requiredScopes: ["db:manage"],
    input: z.object({
      databaseId,
      id: z
        .string()
        .regex(/^[a-zA-Z0-9_-]{1,64}$/)
        .describe("Document ID in flamingo:apis, e.g. 'github'."),
      api: PageApiSchema,
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    run: (backend, auth, input) => backend.apisInstall(auth, input),
  }),

  defineCommand({
    name: "apis_remove",
    title: "Remove Outside API",
    description: "Uninstall an outside API from flamingo:apis, deleting its secrets and every OAuth connection to it.",
    requiredScopes: ["db:manage"],
    input: z.object({ databaseId, id: z.string().min(1) }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    run: (backend, auth, input) => backend.apisRemove(auth, input),
  }),

  defineCommand({
    name: "secrets_request",
    title: "Ask a Person for a Secret",
    description:
      "Get a one-time link (valid 1 hour) where a database owner types a secret (API key, OAuth client secret) into a document field, e.g. path 'flamingo:apis/github', field 'auth.clientSecret'. The value never passes through you; check apis_list for { $secret: true } afterwards.",
    requiredScopes: ["db:manage"],
    input: z.object({
      databaseId,
      path: z.string().min(1),
      field: z.string().min(1),
      label: z.string().max(200).optional(),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    run: (backend, auth, input) => backend.secretsRequest(auth, input),
  }),

  defineCommand({
    name: "apis_fetch",
    title: "Call Outside API",
    description:
      "Send an HTTP request to an installed outside API as yourself (Flamingo adds the credential), e.g. to check an installation. Returns status, headers and up to 64 KiB of body text.",
    requiredScopes: ["data:write"],
    input: z.object({
      databaseId,
      url: z.string().url(),
      method: z.enum(PAGE_API_METHODS).default("GET"),
      headers: z.record(z.string(), z.string()).optional(),
      body: z.string().optional(),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    run: (backend, auth, input) => backend.apisFetch(auth, input),
  }),

  defineCommand({
    name: "pages_preview",
    title: "Preview HTML / Hosted Page",
    description: [
      "Render a saved flamingo:pages route or inline HTML in headless Chromium and return a PNG screenshot, contentHeight, console output, uncaught pageErrors, and failed/blocked requests so you can visually verify layout and fix runtime errors before sharing a site.",
      "Pass { databaseId, route } to render a saved hosted page with live database data (createSiteClient()), /npm/, /fonts/, and Security Rules.",
      "Pass { databaseId, html } to preview unsaved draft HTML inside that database's live Flamingo sandbox (createSiteClient() and sibling flamingo:pages assets work).",
      "Pass { html } without databaseId to preview standalone inline HTML in the same network-less sandbox (/npm/ and /fonts/ work).",
      "Follow org_theme_get styling & layout rules (transparent html/body/outer wrappers, fluid widths, fixed pixel heights for charts, content-driven height without vh/height:100% on html/body, and :root CSS variables).",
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

  defineCommand({
    name: "usage_report",
    title: "Usage & Quota Report",
    description: "Inspect op.read/op.write/op.delete/rt.event/asset/mcp usage and remaining org quotas.",
    requiredScopes: ["billing:read"],
    input: z.object({
      databaseId: z.string().min(1).optional(),
    }),
    annotations: READ_ONLY,
    run: (backend, auth, input) => backend.usageReport(auth, input),
  }),

  defineCommand({
    name: "docs_get",
    title: "Read Flamingo Docs",
    description:
      "Fetch concise Flamingo developer & agent documentation by slug (llms, getting-started, build-an-agent-board, templates, backing-end-user-agents, mcp, cli, auth-and-permissions, hosted-sites, data-model, assets, realtime, logs, client-sdk, page-apis, errors).",
    requiredScopes: [],
    input: z.object({
      slug: z.enum([
        "llms",
        "getting-started",
        "build-an-agent-board",
        "templates",
        "backing-end-user-agents",
        "mcp",
        "cli",
        "auth-and-permissions",
        "hosted-sites",
        "data-model",
        "assets",
        "realtime",
        "logs",
        "client-sdk",
        "page-apis",
        "errors",
      ]),
    }),
    annotations: READ_ONLY,
    run: (backend, _auth, input) => backend.docsGet(input.slug),
  }),
] as const;

export type FlamingoCommandSpec = (typeof FLAMINGO_COMMANDS)[number];
export type FlamingoCommandName = FlamingoCommandSpec["name"];
export type CommandNamed<TName extends FlamingoCommandName> = Extract<FlamingoCommandSpec, { name: TName }>;
/** What a caller passes (before defaults apply). */
export type CommandInput<TName extends FlamingoCommandName> = z.input<CommandNamed<TName>["input"]>;
export type CommandOutput<TName extends FlamingoCommandName> = Awaited<ReturnType<CommandNamed<TName>["run"]>>;

export function findCommand(name: string): FlamingoCommandSpec | undefined {
  return FLAMINGO_COMMANDS.find((command) => command.name === name);
}

/** The command named `name` (always defined: the name is checked at compile time). */
export function commandNamed<TName extends FlamingoCommandName>(name: TName): CommandNamed<TName> {
  return FLAMINGO_COMMANDS.find((command): command is CommandNamed<TName> => command.name === name)!;
}
