import { z } from "zod";
import { RuleMethodSchema, RulesetAstSchema, type AllowMethod } from "./rules-ast.ts";

import {
  DEFAULT_QUERY_LIMIT,
  MAX_ASSET_BYTES,
  MAX_BATCH_ASSERTS,
  MAX_BATCH_OPS,
  MAX_IN_ITEMS,
  MAX_OR_BRANCHES,
  MAX_QUERY_LIMIT,
} from "./limits.ts";
import type { InstalledExtensionRecord } from "./extensions.ts";

/* ----------------------------- Records ----------------------------- */

export interface AssetMarker {
  $asset: string;
}

export interface ExpandedAsset extends AssetMarker {
  url: string;
  expiresAt: string;
  sizeBytes: number;
  mimeType: string;
  /**
   * The SHA-256 (hex) of the file's bytes, computed by Flamingo from the bytes it stored (a
   * single-request upload, a text edit, a copy); `null` when Flamingo never had the whole file pass
   * through it in one piece (an upload in parts, or straight to object storage). Never a value a
   * client declared.
   */
  sha256: string | null;
}

export type RefOnDelete = "none" | "cascade" | "restrict" | "nullify";

export interface RefMarker {
  $ref: string;
  $onDelete?: RefOnDelete;
}

/**
 * Cross-database reference marker.
 * Write `{ $dbRef: "db_...", path?: "col/rec" }`.
 * DatabaseDO validates the target database in the same org, auto-stamps `{ orgId, name, linkedAt }`,
 * and indexes `$dbRef` for querying. Deleting the target database is unrestricted (refs simply become dangling).
 */
export interface DbRefMarker {
  $dbRef: string;
  /** Optional document path inside the referenced database (omit to reference the database itself). */
  path?: string;
  /** Server-populated org ID of the referenced database. */
  orgId?: string;
  /** Server-populated display name of the referenced database. */
  name?: string;
  /** Server-populated ISO timestamp when the reference was created. */
  linkedAt?: string;
}

export interface TimestampMarker {
  $ts: string;
}

/** Write-only sentinel instructing DatabaseDO to mint a cryptographically sealed+signed IdentityValue. */
export interface IdentityWriteOp {
  $identity: true;
}

/**
 * Cryptographically attested, AES-256-GCM sealed + Ed25519 signed identity value.
 * Bound via AAD to (orgId, databaseId, recordPath, fieldPath) so it cannot be forged
 * or transplanted across records or fields.
 */
export interface IdentityValue {
  $identity: string; // idn_...
  sealed: string; // v1.<iv_b64url>.<ciphertext_b64url> (AES-256-GCM)
  sig: string; // Ed25519 signature over canonical attestation payload (b64url)
  keyId: string; // ses_... (session key) or db_... (database fallback key for non-session writes)
  verified: boolean;
  sessionId: string | null;
  agentId: string | null;
  actorId: string | null;
  actorType: PrincipalType;
  participants: string[]; // 0..N human usr_... IDs from the session
  /** Present when minted under preview role simulation: names the real authorizing owner/developer UID. */
  simulatedBy?: string;
  issuedAt: string;
}

export interface RecordEnvelope<TData extends Record<string, unknown> = Record<string, unknown>> {
  id: string;
  path: string;
  collection: string;
  version: number;
  createdAt: string;
  updatedAt: string;
  ownerId: string | null;
  sessionId: string | null;
  createdBy: IdentityValue | null;
  updatedBy: IdentityValue | null;
  score?: number;
  /** Database change-log sequence number at which a write committed (present on write responses). */
  commitSeq?: number;
  data: TData;
}

/* ----------------------------- Atomic Operators ----------------------------- */

export type AtomicOp =
  | { $inc: number }
  | { $addUnique: unknown[] }
  | { $remove: unknown[] }
  | { $unset: true }
  | { $serverTimestamp: true }
  | IdentityWriteOp;

/* ----------------------------- Query AST ----------------------------- */

export const FilterOperatorSchema = z.object({
  $eq: z.unknown().optional(),
  $ne: z.unknown().optional(),
  $gt: z.union([z.number(), z.string()]).optional(),
  $gte: z.union([z.number(), z.string()]).optional(),
  $lt: z.union([z.number(), z.string()]).optional(),
  $lte: z.union([z.number(), z.string()]).optional(),
  $in: z.array(z.unknown()).max(MAX_IN_ITEMS).optional(),
  $nin: z.array(z.unknown()).max(MAX_IN_ITEMS).optional(),
  $contains: z.unknown().optional(),
  $containsAny: z.array(z.unknown()).max(MAX_IN_ITEMS).optional(),
  $exists: z.boolean().optional(),
  $startsWith: z.string().optional(),
});
export type FilterOperator = z.infer<typeof FilterOperatorSchema>;

export interface QueryWhere {
  $and?: QueryWhere[];
  $or?: QueryWhere[];
  [field: string]: unknown;
}

export const QueryWhereSchema: z.ZodType<QueryWhere> = z.lazy(() =>
  z.record(z.string(), z.unknown()).superRefine((obj, ctx) => {
    if ("$or" in obj) {
      if (!Array.isArray(obj.$or) || obj.$or.length === 0 || obj.$or.length > MAX_OR_BRANCHES) {
        ctx.addIssue({
          code: "custom",
          message: `$or must be an array of 1..${MAX_OR_BRANCHES} clauses`,
        });
      }
    }
    if ("$and" in obj) {
      if (!Array.isArray(obj.$and) || obj.$and.length === 0 || obj.$and.length > MAX_OR_BRANCHES) {
        ctx.addIssue({
          code: "custom",
          message: `$and must be an array of 1..${MAX_OR_BRANCHES} clauses`,
        });
      }
    }
  }),
);

export const OrderByClauseSchema = z.object({
  field: z.string().min(1),
  dir: z.enum(["asc", "desc"]).default("asc"),
});
export type OrderByClause = z.infer<typeof OrderByClauseSchema>;

export const FullTextSearchSchema = z.object({
  query: z.string().min(1).max(500),
  fields: z.array(z.string().min(1)).optional(),
});
export type FullTextSearch = z.infer<typeof FullTextSearchSchema>;

export const VectorSearchSchema = z.object({
  field: z.string().min(1),
  values: z.array(z.number().finite()).min(1).max(4096),
  minScore: z.number().finite().optional(),
});
export type VectorSearch = z.infer<typeof VectorSearchSchema>;

export const QueryRequestSchema = z.object({
  collection: z.string().min(1),
  collectionGroup: z.boolean().default(false),
  recursive: z.boolean().optional(),
  where: QueryWhereSchema.optional(),
  search: FullTextSearchSchema.optional(),
  vector: VectorSearchSchema.optional(),
  orderBy: z.array(OrderByClauseSchema).max(4).optional(),
  limit: z.number().int().min(1).max(MAX_QUERY_LIMIT).default(DEFAULT_QUERY_LIMIT),
  cursor: z.string().nullable().optional(),
  select: z.array(z.string().min(1)).optional(),
  explain: z.boolean().default(false),
});
export type QueryRequest = z.infer<typeof QueryRequestSchema>;

export interface QueryExplain {
  /** How candidates were found, e.g. `idx_entries_col_field(status)` or `collection_scan`. */
  indexUsed: string;
  /** Candidate documents (or vector entries) read before `where` filtering. */
  rowsScanned: number;
  /** Most candidates a query may read (`MAX_QUERY_SCAN_DOCUMENTS`); more fails with `SCAN_LIMIT_EXCEEDED`. */
  scanLimit: number;
  /** Stored bytes of the candidates (document bodies, and the vector entries a vector query scores). */
  bytesScanned: number;
  /** Most stored bytes a query's candidates may hold (`MAX_QUERY_SCAN_BYTES`); more fails with `SCAN_LIMIT_EXCEEDED`. */
  scanLimitBytes: number;
  /** Documents checked against `allow list` (rules are not filters: all must pass). */
  rulesChecked: number;
  opsCharged: number;
}

export interface OperationCounts {
  read: number;
  write: number;
  delete: number;
  quotaRemaining: number;
}

export interface QueryResponse<TData extends Record<string, unknown> = Record<string, unknown>> {
  records: RecordEnvelope<TData>[];
  nextCursor: string | null;
  ops: OperationCounts;
  explain?: QueryExplain;
}

/* ----------------------------- Batch ----------------------------- */

export const BatchOperationSchema = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("create"),
    collection: z.string().min(1),
    id: z.string().min(1).optional(),
    data: z.record(z.string(), z.unknown()),
  }),
  z.object({
    op: z.literal("update"),
    path: z.string().min(1),
    data: z.record(z.string(), z.unknown()),
    ifVersion: z.number().int().positive().optional(),
  }),
  z.object({
    op: z.literal("delete"),
    path: z.string().min(1),
    ifVersion: z.number().int().positive().optional(),
  }),
  /**
   * Precondition: the batch commits only if the document is at `version` (`null`: does not
   * exist) before the batch. Writes nothing; needs `allow get` on the document when it exists.
   */
  z.object({
    op: z.literal("assert"),
    path: z.string().min(1),
    version: z.number().int().positive().nullable(),
  }),
  /**
   * Precondition: the batch commits only if `query` (run as the caller before the batch) still
   * returns exactly `records`, in order, at those versions: no document of the page changed,
   * left, or newly matched. With `nextCursor`, the page's `nextCursor` must be unchanged too
   * (`null`: no more matches follow it). Writes nothing.
   */
  z.object({
    op: z.literal("assertQuery"),
    query: QueryRequestSchema,
    records: z
      .array(z.object({ path: z.string().min(1), version: z.number().int().positive() }))
      .max(MAX_QUERY_LIMIT),
    nextCursor: z.string().nullable().optional(),
  }),
]);
export type BatchOperation = z.infer<typeof BatchOperationSchema>;
/** A batch operation that writes (`create`, `update`, `delete`). */
export type BatchWriteOperation = Extract<BatchOperation, { op: "create" | "update" | "delete" }>;
/** A batch precondition (`assert`, `assertQuery`): checked against the database before the batch. */
export type BatchAssertOperation = Extract<BatchOperation, { op: "assert" | "assertQuery" }>;

export function isBatchAssertOperation(op: BatchOperation): op is BatchAssertOperation {
  return op.op === "assert" || op.op === "assertQuery";
}

/**
 * What a batch operation touches and how: writes name their document (a create its collection),
 * preconditions the document or collection they read. Capabilities that limit where their holder
 * may read or write check every operation against this.
 */
export function batchOperationAccess(op: BatchOperation): { access: "read" | "write"; path: string } {
  switch (op.op) {
    case "create":
      return { access: "write", path: op.collection };
    case "update":
    case "delete":
      return { access: "write", path: op.path };
    case "assert":
      return { access: "read", path: op.path };
    case "assertQuery":
      return { access: "read", path: op.query.collection };
  }
}

/** The result a precondition contributes to a batch's results (it writes nothing). */
export function assertedBatchResult(op: BatchAssertOperation): { asserted: true; path: string } | { asserted: true; collection: string } {
  return op.op === "assert" ? { asserted: true, path: op.path } : { asserted: true, collection: op.query.collection };
}

/** 1..{@link MAX_BATCH_OPS} writes plus up to {@link MAX_BATCH_ASSERTS} preconditions (at least one operation). */
export const BatchOperationsSchema = z
  .array(BatchOperationSchema)
  .min(1)
  .max(MAX_BATCH_OPS + MAX_BATCH_ASSERTS)
  .superRefine((operations, ctx) => {
    const asserts = operations.filter(isBatchAssertOperation).length;
    if (operations.length - asserts > MAX_BATCH_OPS) {
      ctx.addIssue({ code: "custom", message: `A batch writes at most ${MAX_BATCH_OPS} documents.` });
    }
    if (asserts > MAX_BATCH_ASSERTS) {
      ctx.addIssue({ code: "custom", message: `A batch checks at most ${MAX_BATCH_ASSERTS} preconditions.` });
    }
  });

export const BatchRequestSchema = z.object({
  operations: BatchOperationsSchema,
});
export type BatchRequest = z.infer<typeof BatchRequestSchema>;

/* ----------------------------- Auth, Agents & Sessions ----------------------------- */

export type PrincipalType = "user" | "agent" | "service";

export interface AgentContext {
  id: string;
  kind: "coding" | "runtime";
  scopes: string[];
  name?: string | null;
  handle?: string | null;
}

/**
 * Identity of an agent acting directly or on behalf of an authenticated user (e.g. an
 * interactive coding agent connected over OAuth 2.1 `/mcp`).
 */
export interface ActorAgentContext {
  id: string;
  name: string;
  handle: string;
  kind: "coding" | "runtime";
}

export interface DatabaseAgentInfo {
  id: string;
  name: string;
  handle: string;
  kind: "coding" | "runtime";
  lastSeenAt: string;
}

export interface MemberContext {
  id: string;
  roles: string[];
  dbGrants: string[];
}

export type AgentSessionStatus = "active" | "paused" | "closed";

export interface AgentSessionRecord {
  id: string;
  agentId: string;
  participants: string[]; // 0..N human usr_... IDs
  status: AgentSessionStatus;
  metadata: Record<string, unknown>;
  /** Ed25519 public key (JWK) that signs all `$identity` attestations minted by this session. */
  publicKeyJwk?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface AuthRoleSimulation {
  /** Exact effective roles to test as (replaces org + database roles for Security Rules and developer checks). */
  roles: string[];
  /** Optional simulated principal UID (defaults to the caller's own UID). */
  uid?: string;
  /** Optional simulated display name exposed via `site.info().viewer.name`, `$actor`, and `request.auth.token.flamingo.display_name`. */
  displayName?: string;
  /** Optional simulated principal type (`user` default, or `agent`). */
  principalType?: "user" | "agent";
  /** Real caller UID who authorized this simulation (re-verified against MemberDO and DatabaseDO on every request). */
  authorizedByUid: string;
  /** Principal type of the real caller who authorized this simulation (`user`, `agent`, or `service`). */
  authorizedByPrincipalType?: PrincipalType;
}

export interface AuthContext {
  orgId: string;
  principalType: PrincipalType;
  uid: string | null;
  issuer: string | null;
  member: MemberContext | null;
  /** Database-scoped roles (e.g. 'owner', 'developer', 'editor', 'viewer') within the target DatabaseDO. */
  dbRoles: string[];
  agent: AgentContext | null;
  /** Optional active agent metadata (populated for both headless agents and interactive MCP coding agents). */
  actorAgent?: ActorAgentContext | null;
  /** Non-null when this request originates from an attenuated sandboxed extension capability. */
  extensionId?: string | null;
  /**
   * Non-null while a database tool (`flamingo:tools/<toolId>`) runs on this caller's behalf:
   * Security Rules see it as `request.auth.token.flamingo.tool`. Only the tool runner sets it.
   */
  toolId?: string | null;
  session: Pick<AgentSessionRecord, "id" | "agentId" | "participants" | "status"> | null;
  claims: Record<string, unknown>;
  scopes: string[];
  /** Verified credential expiration timestamp in Unix milliseconds (`null`/omitted if non-expiring). */
  expiresAt?: number | null;
  /** When true ("View as member"), opt out of owner/developer/admin rule bypass for this request. */
  enforceRules?: boolean;
  /**
   * Server-verified preview/test role simulation minted only for a database owner or developer.
   * Replaces effective roles (and optionally UID/display name) for hosted-site preview and automation.
   */
  roleSimulation?: AuthRoleSimulation | null;
}

export const OidcProviderConfigSchema = z.object({
  id: z.string().min(1),
  issuer: z.string().url(),
  jwksUri: z.string().url(),
  audience: z.union([z.string(), z.array(z.string())]).optional(),
  claimMap: z
    .object({
      uid: z.string().default("sub"),
      roles: z.string().optional(),
      email: z.string().optional(),
    })
    .default({ uid: "sub" }),
});
export type OidcProviderConfig = z.infer<typeof OidcProviderConfigSchema>;

export const CreateSessionSchema = z.object({
  id: z.string().min(1).optional(),
  agentId: z.string().min(1),
  participants: z.array(z.string().min(1)).default([]),
  metadata: z.record(z.string(), z.unknown()).default({}),
});
export type CreateSessionInput = z.infer<typeof CreateSessionSchema>;

/* ----------------------------- Rules, Indexes & Audit ----------------------------- */

/** Maximum size of a rules source file. */
export const MAX_RULES_SOURCE_BYTES = 256 * 1024;

export const CompositeIndexFieldSchema = z.object({
  field: z.string().min(1),
  dir: z.enum(["asc", "desc"]).default("asc"),
});

export const CompositeIndexSpecSchema = z.object({
  name: z.string().min(1),
  collection: z.string().min(1),
  collectionGroup: z.boolean().default(false),
  fields: z.array(CompositeIndexFieldSchema).min(2).max(6),
});
export type CompositeIndexSpec = z.infer<typeof CompositeIndexSpecSchema>;

export const VectorMetricSchema = z.enum(["cosine", "dot", "l2"]);
export type VectorMetric = z.infer<typeof VectorMetricSchema>;

export const VectorFieldSpecSchema = z.object({
  dimensions: z.number().int().min(1).max(4096),
  metric: VectorMetricSchema.default("cosine"),
});
export type VectorFieldSpec = z.infer<typeof VectorFieldSpecSchema>;

/**
 * Opt-in equality indexing of fields (dotted paths into nested maps, e.g. `address.city`) for
 * documents matching `match`. Nothing is indexed unless declared.
 */
export const IndexedFieldsSpecSchema = z.object({
  /** Document path template, e.g. `tasks/{taskId}` or `users/{userId}/{rest=**}`. */
  match: z.string().min(1),
  fields: z.array(z.string().min(1)).min(1),
});
export type IndexedFieldsSpec = z.infer<typeof IndexedFieldsSpecSchema>;

/**
 * Opt-in full-text indexing of string fields (or arrays of strings) for documents matching `match`.
 *
 * Every database encrypts its data, and a full-text index has to store the text it indexes
 * unencrypted, so each entry must allowlist its fields explicitly with `unencrypted: true`:
 * `rules_plan` / `rules_apply` refuse an entry without it, with a diagnostic saying what to add.
 * (The field stays optional in the schema only so that a missing marker gets that diagnostic.)
 */
export const FullTextFieldsSpecSchema = z.object({
  match: z.string().min(1),
  fields: z.array(z.string().min(1)).min(1),
  unencrypted: z.boolean().optional(),
});
export type FullTextFieldsSpec = z.infer<typeof FullTextFieldsSpecSchema>;

/** A `fullTextFields` entry, by its position in the bundle. */
export interface FullTextFieldsEntry {
  /** Position in `fullTextFields`. */
  index: number;
  match: string;
  fields: string[];
}

/** What a database stores unencrypted for search (absent when the rules have no `fullTextFields`, and nothing changed in them). */
export interface FullTextEncryptionReport {
  /** Every entry (each is marked `unencrypted: true`): their fields' text is stored unencrypted in the full-text index. */
  unencrypted: FullTextFieldsEntry[];
  /**
   * Entries Flamingo marked `unencrypted: true` itself when the database started encrypting its
   * data (rules applied before every database encrypted), so their search kept working as before.
   * Present until the rules are next applied.
   */
  marked?: FullTextFieldsEntry[];
  /**
   * Entries without the marker that a database encrypting under its organization's own key ignored
   * (nothing was indexed for them), which Flamingo removed from its rules. Present until the rules
   * are next applied.
   */
  removed?: FullTextFieldsEntry[];
  /** The same in a sentence, for people. */
  notice: string;
}

/** Opt-in vector indexing of numeric-array fields (field → dimensions/metric) for documents matching `match`. */
export const VectorFieldsSpecSchema = z.object({
  match: z.string().min(1),
  fields: z.record(z.string().min(1), VectorFieldSpecSchema),
});
export type VectorFieldsSpec = z.infer<typeof VectorFieldsSpecSchema>;

export const RulesSourceSchema = z
  .string()
  .refine((src) => new TextEncoder().encode(src).byteLength <= MAX_RULES_SOURCE_BYTES, {
    message: `Rules source exceeds ${MAX_RULES_SOURCE_BYTES} bytes`,
  });

/**
 * Everything a database enforces about its data:
 * - `rules`: Security Rules, either as source text
 *   (`match /users/{userId} { ... }`) or as its JSON AST.
 * - `indexes`: composite indexes.
 * - `indexedFields`: opt-in equality indexes, which let queries skip scanning.
 * - `fullTextFields` / `vectorFields`: opt-in full-text and vector search indexes.
 */
export const DatabaseRulesBundleSchema = z.object({
  rules: z.union([RulesSourceSchema, RulesetAstSchema]),
  indexes: z.array(CompositeIndexSpecSchema).default([]),
  indexedFields: z.array(IndexedFieldsSpecSchema).default([]),
  fullTextFields: z.array(FullTextFieldsSpecSchema).default([]),
  vectorFields: z.array(VectorFieldsSpecSchema).default([]),
});
export type DatabaseRulesBundle = z.input<typeof DatabaseRulesBundleSchema>;

/** The active rules of a database as returned by `rules_get`: canonical source plus its JSON AST. */
export interface ActiveRulesBundle {
  version: number;
  rules: string;
  ast: z.infer<typeof RulesetAstSchema>;
  indexes: CompositeIndexSpec[];
  indexedFields: IndexedFieldsSpec[];
  fullTextFields: FullTextFieldsSpec[];
  vectorFields: VectorFieldsSpec[];
  /** The fields the database stores unencrypted for search (absent without `fullTextFields`). */
  fullTextEncryption?: FullTextEncryptionReport;
}

/** A rules compile error, positioned in the source when known. */
export interface RulesDiagnostic {
  message: string;
  line?: number;
  column?: number;
}

/** Actor agent metadata simulated in `rules_test` (`request.auth.token.flamingo.actor_agent`). */
export const SimulatedActorAgentSchema = z.union([
  z.string().min(1),
  z.object({
    id: z.string().min(1).optional(),
    name: z.string().min(1),
    handle: z.string().min(1).optional(),
    kind: z.enum(["coding", "runtime"]).default("coding"),
  }),
]);
export type SimulatedActorAgent = z.input<typeof SimulatedActorAgentSchema>;

/** Caller to simulate in `rules_test` (maps onto `request.auth`; always a signed-in org member). */
export const SimulatedAuthSchema = z.object({
  principalType: z.enum(["user", "agent", "service"]).default("user"),
  uid: z.string().min(1),
  /** Effective org + database roles (`request.auth.token.flamingo.roles`). */
  roles: z.array(z.string().min(1)).default([]),
  /** Optional database-scoped roles merged into `request.auth.token.flamingo.roles`. */
  dbRoles: z.array(z.string().min(1)).optional(),
  /** Optional display name (`request.auth.token.flamingo.display_name`). */
  displayName: z.string().min(1).nullable().optional(),
  /** Optional coding/runtime agent acting for this caller (`request.auth.token.flamingo.actor_agent`). Pass a name string (e.g. `"Robin"`) or object. */
  actorAgent: SimulatedActorAgentSchema.nullable().optional(),
  /** Extra verified token claims (`request.auth.token.<claim>`). */
  claims: z.record(z.string(), z.unknown()).default({}),
  /** Active AgentSession bound to the request. */
  session: z
    .object({
      id: z.string().min(1),
      agentId: z.string().min(1),
      participants: z.array(z.string().min(1)).default([]),
      status: z.enum(["active", "paused", "closed"]).default("active"),
    })
    .nullable()
    .default(null),
});
export type SimulatedAuth = z.input<typeof SimulatedAuthSchema>;

export const RulesTestInputSchema = z.object({
  method: RuleMethodSchema,
  /** Document path, e.g. `users/usr_1/notes/n1`. */
  path: z.string().min(1),
  /** Draft rules source to test instead of the active rules. */
  rules: z.string().optional(),
  /** Simulated signed-in org member caller; omitted = the calling principal. */
  auth: SimulatedAuthSchema.optional(),
  /** Stored document (`resource`); omitted or `null` = the document does not exist. */
  resource: z
    .object({
      data: z.record(z.string(), z.unknown()),
      ownerId: z.string().nullable().optional(),
      sessionId: z.string().nullable().optional(),
    })
    .nullable()
    .optional(),
  /** Document data after the write (`request.resource.data`) for create/update. */
  requestData: z.record(z.string(), z.unknown()).nullable().optional(),
});
export type RulesTestInput = z.input<typeof RulesTestInputSchema>;

export interface RulesTestResult {
  allowed: boolean;
  /** Set when the caller bypasses rules (database owner/developer/admin or service principal). */
  bypass: "developer" | null;
  evaluations: AllowEvaluation[];
  /** Compile errors when a draft `rules` source fails to compile. */
  diagnostics: RulesDiagnostic[];
}

export interface RulesPlanResult {
  valid: boolean;
  diagnostics: RulesDiagnostic[];
  indexCount: number;
  indexedFieldCount: number;
  /** The fields the bundle would store unencrypted for search (absent without `fullTextFields`). */
  fullTextEncryption?: FullTextEncryptionReport;
}

/** What `rules_apply` returns: the new version, and what the rules store unencrypted for search. */
export interface RulesApplyResult {
  version: number;
  fullTextEncryption?: FullTextEncryptionReport;
}

/** One sub-expression or function call checked while explaining a failing `allow` condition. */
export interface AllowConditionCheck {
  expr: string;
  result: boolean;
  error?: string;
  /** Name of the user-defined function invoked, if this check called one. */
  fn?: string;
  /** Breakdown of the sub-conditions or function body that produced this result. */
  details?: AllowConditionCheck[];
}

/** One evaluated `allow` statement in a rules decision trace. */
export interface AllowEvaluation {
  /** Full match path, e.g. `/users/{userId}/notes/{noteId}`. */
  match: string;
  methods: AllowMethod[];
  line?: number;
  column?: number;
  result: boolean;
  /** Evaluation error that caused the condition to deny (e.g. missing field, null auth). */
  error?: string;
  /** Canonical printed condition expression (included in `rules_test` traces). */
  condition?: string;
  /** Sub-condition / function breakdown showing which check made this `allow` line false. */
  checks?: AllowConditionCheck[];
}

export interface SecurityCheckItem {
  id: string;
  title: string;
  state: "pass" | "warn" | "fail";
  target?: string;
  /** Line in the rules source the check refers to. */
  line?: number;
  warning?: string;
  solution?: string;
}

export interface SecurityAuditReport {
  version: string;
  state: "pass" | "warn" | "fail";
  checks: SecurityCheckItem[];
}

/* ----------------------------- Assets ----------------------------- */

export type AssetStatus = "staging" | "staged_verified" | "committed" | "orphan";

export const AssetIntentRequestSchema = z.object({
  filename: z.string().min(1).max(255),
  mimeType: z.string().min(1).max(128),
  sizeBytes: z.number().int().min(1).max(MAX_ASSET_BYTES),
});
export type AssetIntentRequest = z.infer<typeof AssetIntentRequestSchema>;

/** A new file awaiting its upload: every intent stores its own object (nothing is shared between files). */
export interface AssetIntentResponse {
  assetId: string;
  status: "staging";
  /** Upload in one request: `PUT` the whole file here, with exactly `uploadHeaders`. */
  uploadUrl?: string;
  uploadHeaders?: Record<string, string>;
  /** When the upload's URLs (single or multipart) stop working. */
  expiresAt?: string;
  /** Upload in parts instead (present in place of `uploadUrl` when the file is too large for one request). */
  multipart?: AssetMultipartUpload;
}

/**
 * A file uploaded through Flamingo in parts: `PUT` each part (in any order, concurrently, a part
 * again if its request failed) to its `url` with exactly its `headers`, then `POST` to
 * `complete.url`. To give up, `DELETE` `abort.url`. Every URL is signed and expires at the intent's
 * `expiresAt`.
 */
export interface AssetMultipartUpload {
  /** The size of every part but the last (which holds the rest). */
  partSizeBytes: number;
  /** Every part, in order: part `n` holds the file's bytes from `(n - 1) * partSizeBytes`. */
  parts: AssetUploadPart[];
  complete: { method: "POST"; url: string };
  abort: { method: "DELETE"; url: string };
}

export interface AssetUploadPart {
  /** 1-based. */
  partNumber: number;
  /** The part's exact size: a body of any other size is refused. */
  sizeBytes: number;
  url: string;
  headers: Record<string, string>;
}

/**
 * The customer-supplied key an object is stored under (the object storage encrypts it with that
 * key and cannot read it without), and the id of the data key it was derived from.
 */
export interface ObjectEncryption {
  keyId: string;
  /** 32 raw bytes, unique to the object. Never put in a URL, a token or a response. */
  key: Uint8Array;
}

/** An object in asset storage, and the key it is stored under (`null`: stored without a customer key). */
export interface StoredObjectRef {
  objectKey: string;
  encryption: ObjectEncryption | null;
}

export interface AssetRecord {
  id: string;
  objectKey: string;
  status: AssetStatus;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  /**
   * The SHA-256 (hex) of the file's bytes, computed by Flamingo from the bytes it stored (a
   * single-request upload, a text edit, a copy); `null` when Flamingo never had the whole file pass
   * through it in one piece (an upload in parts, or straight to object storage). Never a value a
   * client declared.
   */
  sha256: string | null;
  refCount: number;
  expiresAt: number | null;
  orphanSince: number | null;
  createdAt: number;
}

export const AssetTextEditSchema = z.object({
  target: z.string().min(1),
  replacement: z.string(),
  replaceAll: z.boolean().optional(),
});
export type AssetTextEdit = z.infer<typeof AssetTextEditSchema>;

export const EditRecordAssetInputSchema = z.object({
  path: z.string().min(1),
  field: z.string().min(1).default("asset"),
  edits: z.array(AssetTextEditSchema).min(1).max(100),
  ifVersion: z.number().int().positive().optional(),
  ignoreHtmlErrors: z.boolean().optional(),
});
export type EditRecordAssetInput = z.infer<typeof EditRecordAssetInputSchema>;

export interface EditRecordAssetResult {
  record: RecordEnvelope;
  previousAssetId: string;
  assetId: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  replacements: number;
}

export const ReadRecordAssetInputSchema = z.object({
  path: z.string().min(1),
  field: z.string().min(1).default("asset"),
  startLine: z.number().int().min(1).optional(),
  endLine: z.number().int().min(1).optional(),
  query: z.string().min(1).max(200).optional(),
  caseSensitive: z.boolean().optional(),
});
export type ReadRecordAssetInput = z.infer<typeof ReadRecordAssetInputSchema>;

export interface AssetTextMatch {
  line: number;
  column: number;
  snippet: string;
}

export interface ReadRecordAssetResult {
  assetId: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  totalLines: number;
  startLine: number;
  endLine: number;
  truncated: boolean;
  content: string;
  matches?: AssetTextMatch[];
}

/* ----------------------------- Realtime LiveQuery ----------------------------- */

export const LIVE_QUERY_EVENT_TYPES = ["create", "update", "delete", "enter", "leave"] as const;
export const LiveQueryEventTypeSchema = z.enum(LIVE_QUERY_EVENT_TYPES);
export type LiveQueryEventType = z.infer<typeof LiveQueryEventTypeSchema>;

export type LiveQueryOverflowReason = "rate_limit" | "backlog_expired";

export interface RecordsWatchRequest {
  collection: string;
  collectionGroup?: boolean;
  recursive?: boolean;
  where?: QueryWhere;
  orderBy?: OrderByClause[];
  limit?: number;
  includeInitial?: boolean;
  afterSeq?: number;
  events?: LiveQueryEventType[];
  /** Maximum wait window in milliseconds (0..30000, default 15000). */
  timeoutMs?: number;
  /** Return immediately once initial data (when includeInitial is true) or the first matching event arrives. */
  returnOnFirst?: boolean;
  /** Maximum number of live events to collect per call (1..100, default 50). */
  maxEvents?: number;
}

export interface RecordsWatchEvent<TData extends Record<string, unknown> = Record<string, unknown>> {
  seq: number;
  event: LiveQueryEventType;
  record: RecordEnvelope<TData>;
  previous?: RecordEnvelope<TData>;
}

export interface RecordsWatchOverflow {
  seq: number;
  skipped: number;
  reason: LiveQueryOverflowReason;
  code: "SUBSCRIPTION_OVERFLOW";
  message: string;
  resyncRequired: true;
}

export type RecordsWatchStopReason = "snapshot" | "event" | "max_events" | "timeout" | "overflow";

export interface RecordsWatchResponse<TData extends Record<string, unknown> = Record<string, unknown>> {
  collection: string;
  recursive: boolean;
  collectionGroup: boolean;
  lastSeq: number;
  snapshot: { seq: number; records: RecordEnvelope<TData>[]; truncated?: boolean } | null;
  events: RecordsWatchEvent<TData>[];
  overflow: RecordsWatchOverflow | null;
  timedOut: boolean;
  reason: RecordsWatchStopReason;
}

export interface PresenceViewer {
  id: string;
  uid: string | null;
  name: string;
  initials: string;
  page: string;
  tabs: number;
  joinedAt: number;
}

export const LiveQueryClientFrameSchema = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("auth"),
    token: z.string().min(1),
    sessionId: z.string().min(1).optional(),
  }),
  z.object({
    op: z.literal("subscribe"),
    subId: z.string().min(1),
    collection: z.string().min(1),
    collectionGroup: z.boolean().default(false),
    recursive: z.boolean().default(false),
    where: QueryWhereSchema.optional(),
    orderBy: z.array(OrderByClauseSchema).max(4).optional(),
    limit: z.number().int().min(1).max(MAX_QUERY_LIMIT).default(50),
    includeInitial: z.boolean().default(true),
    afterSeq: z.number().int().nonnegative().optional(),
    maxEventsPerSecond: z.number().int().min(1).max(1000).optional(),
  }),
  z.object({
    op: z.literal("unsubscribe"),
    subId: z.string().min(1),
  }),
  z.object({
    op: z.literal("presence"),
    page: z.string().min(1).max(512),
    name: z.string().max(120).optional(),
  }),
  z.object({
    op: z.literal("ping"),
  }),
]);
export type LiveQueryClientFrame = z.infer<typeof LiveQueryClientFrameSchema>;

export type LiveQueryServerFrame =
  | { op: "auth_ok"; principalId: string | null; expiresAt: number | null }
  | { op: "subscribed"; subId: string; queryHash: string }
  | { op: "synced"; subId: string; seq: number }
  | { op: "unsubscribed"; subId: string }
  | { op: "presence"; viewers: PresenceViewer[]; selfId: string }
  | { op: "snapshot"; subId: string; seq: number; records: RecordEnvelope[]; truncated?: boolean }
  | {
      op: "event";
      subId: string;
      seq: number;
      event: LiveQueryEventType;
      record: RecordEnvelope;
      previous?: RecordEnvelope;
      /** Optional caller-supplied mutation ID echoed back so the originating client never double-applies optimistic ops. */
      clientMutationId?: string;
    }
  | {
      op: "overflow";
      subId: string;
      seq: number;
      skipped: number;
      reason: LiveQueryOverflowReason;
      code: "SUBSCRIPTION_OVERFLOW";
      message: string;
      resyncRequired: true;
    }
  | { op: "pong" }
  | { op: "error"; subId?: string; code: string; message: string; hint?: string };

/* ----------------------------- Operation Accounting ----------------------------- */

export const USAGE_METRICS = [
  "op.read",
  "op.write",
  "op.delete",
  "rt.event",
  "rt.conn_sec",
  "asset.ingress_bytes",
  "asset.storage_byte_hours",
  "asset.egress_ops",
  "mcp.tool_call",
  "api.call",
  "tool.call",
] as const;

export type UsageMetric = (typeof USAGE_METRICS)[number];

export interface UsageEvent {
  eventId: string;
  orgId: string;
  databaseId: string | null;
  principalId: string | null;
  sessionId: string | null;
  metric: UsageMetric;
  units: number;
  ts: number;
}

export interface QuotaLease {
  databaseId: string;
  grantedOps: number;
  grantedStorageBytes: number;
  hardLimit: boolean;
  softCapWarning: boolean;
  resetsAt: string;
}

export interface UsageReport {
  orgId: string;
  databaseId?: string;
  periodStart: string;
  periodEnd: string;
  totals: Record<UsageMetric, number>;
  quota: {
    opsLimit: number;
    opsUsed: number;
    opsRemaining: number;
    storageBytesLimit: number;
    storageBytesUsed: number;
    resetsAt: string;
  };
}

/* ----------------------------- Templates ----------------------------- */

/**
 * A database marked as a template can be instantiated into a brand-new database: its rules,
 * index settings, documents and assets are copied. `org` templates are visible inside their
 * organization; `public` templates (set by superadmins) are visible to every signed-in user.
 */
export const TemplateVisibilitySchema = z.enum(["org", "public"]);
export type TemplateVisibility = z.infer<typeof TemplateVisibilitySchema>;

export const DatabaseTemplateInputSchema = z.object({
  title: z.string().trim().min(1).max(120),
  description: z.string().trim().max(2000).default(""),
});
export type DatabaseTemplateInput = z.input<typeof DatabaseTemplateInputSchema>;

export const DatabaseFolderNameSchema = z.string().trim().min(1).max(64);
export const DatabaseNameSchema = z.string().trim().min(1).max(64);

/* ----------------------------- Audit Log ----------------------------- */

export const AUDIT_ACTIONS = [
  "database.create",
  "database.rename",
  "database.move",
  "database.delete",
  "database.clone",
  "database.template.set",
  "database.template.unset",
  "folder.create",
  "folder.rename",
  "folder.delete",
  "org.theme.set",
  "org.theme.reset",
  "org.encryption.set",
  "org.encryption.remove",
  "api_key.create",
  "api_key.revoke",
  "agent.register",
  "rules.apply",
  "extension.install",
  "extension.remove",
  "role.set",
  "checkpoint.create",
  "checkpoint.rollback",
  "pages.publish",
  "pages.delete",
  "apis.install",
  "apis.remove",
  "tools.install",
  "tools.remove",
] as const;

export const AuditActionSchema = z.enum(AUDIT_ACTIONS);
export type AuditAction = z.infer<typeof AuditActionSchema>;

export const AUDIT_RESOURCE_TYPES = [
  "database",
  "folder",
  "org",
  "api_key",
  "agent",
  "rules",
  "extension",
  "role",
  "checkpoint",
  "page",
  "api",
  "tool",
] as const;
export const AuditResourceTypeSchema = z.enum(AUDIT_RESOURCE_TYPES);
export type AuditResourceType = z.infer<typeof AuditResourceTypeSchema>;

export const AUDIT_SOURCES = ["console", "mcp", "rpc", "api", "system"] as const;
export const AuditSourceSchema = z.enum(AUDIT_SOURCES);
export type AuditSource = z.infer<typeof AuditSourceSchema>;

export interface AuditActor {
  id: string | null;
  type: PrincipalType | "system";
  name?: string | null;
  /** Pairwise Bouncer `sub` of the admin acting via RFC 8693 `act` impersonation, when present. */
  impersonatedBy?: string | null;
  agentId?: string | null;
  agentName?: string | null;
  agentKind?: "coding" | "runtime" | null;
  sessionId?: string | null;
  participants?: string[];
  source?: AuditSource;
}

export interface AuditLogEntry {
  id: string;
  orgId: string;
  /** Set on entries from a sharded per-database audit log (or when scoped to one database). */
  databaseId?: string | null;
  action: AuditAction;
  resourceType: AuditResourceType;
  resourceId: string;
  resourceName: string | null;
  actor: AuditActor;
  details: Record<string, unknown>;
  createdAt: string;
  ts: number;
}

export const AuditLogQuerySchema = z.object({
  action: AuditActionSchema.optional(),
  resourceType: AuditResourceTypeSchema.optional(),
  resourceId: z.string().min(1).optional(),
  actorId: z.string().min(1).optional(),
  since: z.string().min(1).optional(),
  until: z.string().min(1).optional(),
  limit: z.number().int().min(1).max(MAX_QUERY_LIMIT).default(50),
  cursor: z.string().min(1).nullable().optional(),
});
export type AuditLogQueryInput = z.input<typeof AuditLogQuerySchema>;

export interface AuditLogQueryResponse {
  entries: AuditLogEntry[];
  nextCursor: string | null;
}

export interface DatabaseSummary {
  database: {
    id: string;
    orgId: string;
    name: string;
    ownerId: string | null;
    folderId: string | null;
    folderName: string | null;
    createdAt: string;
    rulesVersion: number;
    isTemplate: boolean;
  };
  extensions: Array<{ id: string; version: string; scope: "database" | "org" }>;
  totalRecords: number;
  collections: Array<{
    path: string;
    count: number;
    lastUpdatedAt: string;
  }>;
  pages: Array<{
    route: string;
    contentType: string;
  }>;
  apis: string[];
  assets: {
    count: number;
    totalBytes: number;
  };
}

/**
 * Create a database. `name` is required unless `template` (a featured template slug or
 * `<orgId>/<databaseId>`) is given, in which case it defaults to the template's title. An `id` that
 * already exists returns that database unchanged, so retries with the same `id` are idempotent.
 */
export interface CreateDatabaseInput {
  name?: string;
  id?: string;
  template?: string;
  folderId?: string | null;
  /** Optional extension slugs or tarball URLs to install when creating the database. */
  extensions?: string[];
}

/**
 * Clone a database within its organization: a new database owned by the caller, holding a copy
 * of the source's rules, documents, files and extensions. `name` defaults to `<source> (copy)`;
 * `folderId` defaults to the source's folder (`null` = Unfiled). An `id` that already exists
 * returns that database unchanged, so retries with the same `id` are idempotent.
 */
export interface CloneDatabaseInput {
  databaseId: string;
  name?: string;
  id?: string;
  folderId?: string | null;
}

const CLONE_NAME_SUFFIX = " (copy)";

/** A clone's name unless one is given: `<source name> (copy)`, within the database name limit. */
export function defaultCloneName(sourceName: string): string {
  const maxLength = DatabaseNameSchema.maxLength ?? 64;
  return `${sourceName.slice(0, maxLength - CLONE_NAME_SUFFIX.length)}${CLONE_NAME_SUFFIX}`;
}

/**
 * What sharing a database as a template means for its contents when its data key is wrapped by
 * the organization's own KMS key: copies leave that key's control.
 */
export const CUSTOMER_KEY_TEMPLATE_NOTICE =
  "This database's data is encrypted under your organization's own KMS key. Members who copy this template " +
  "receive its documents and files decrypted: copies in your organization are encrypted again under keys your " +
  "KMS key wraps, but if the template is made public, copies in other organizations are encrypted under those " +
  "organizations' keys, out of your key's control, and revoking your key does not reach them.";

export interface DatabaseTemplateInfo {
  orgId: string;
  databaseId: string;
  title: string;
  description: string;
  visibility: TemplateVisibility;
  updatedAt: string;
  /**
   * Set when sharing a database whose data key the organization's own KMS key wraps: what sharing
   * it means for its contents ({@link CUSTOMER_KEY_TEMPLATE_NOTICE}).
   */
  notice?: string;
}

/**
 * How a new database's contents are copied from another: from a `template` (possibly in another
 * organization: self-contained, size-capped, no `$identity` values) or as a `clone` within the
 * same organization (any size; `$dbRef`s to the org's other databases are kept).
 */
export type DatabaseCopyKind = "template" | "clone";

/** Where a database's initial contents came from, as recorded in its audit logs. */
export type DatabaseCopyOrigin =
  | { kind: "template"; template: string }
  | { kind: "clone"; databaseId: string };

/** Audit `details` naming a database's copy origin. */
export function databaseCopyAuditDetails(origin: DatabaseCopyOrigin | null | undefined): Record<string, string> {
  if (!origin) return {};
  return origin.kind === "template" ? { template: origin.template } : { clonedFrom: origin.databaseId };
}

/** What a copy needs before its documents: read from the source before the copy is created. */
export interface DatabaseCopyManifest {
  kind: DatabaseCopyKind;
  sourceOrgId: string;
  /** `$dbRef`s to the source itself are re-pointed at the copy. */
  sourceDatabaseId: string;
  /** Serialized rules bundle (`{ rules, indexes, indexedFields, fullTextFields, vectorFields }`). */
  bundle: DatabaseRulesBundle;
  /** Installed database extensions (clones only; their files are shared by content hash). */
  extensions: InstalledExtensionRecord[];
  /** Documents in the source when the manifest was read. */
  records: number;
}

/** A file a copied document references (copied object by object in R2). */
export interface DatabaseCopyAsset {
  id: string;
  /** Where the source stores it, and the key to read it with (crosses Workers RPC only). */
  object: StoredObjectRef;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  /** As the source computed it (see {@link ExpandedAsset.sha256}). */
  sha256: string | null;
}

/** One page of a copy's documents, in path order, with the files they reference. */
export interface DatabaseCopyPage {
  records: Array<{ collection: string; id: string; data: Record<string, unknown> }>;
  assets: DatabaseCopyAsset[];
  /** `$identity` values left out of these documents (sealed to the source, so not copyable). */
  clearedIdentities: number;
  /** Pass to the next page request; `null` after the last page. */
  nextCursor: string | null;
}

/** What a finished copy holds. */
export interface DatabaseCopyResult {
  records: number;
  assets: number;
  extensions: number;
  clearedIdentities: number;
}

/** Maximum documents a template may hold. */
export const MAX_TEMPLATE_RECORDS = 2_000;
/** Maximum total JSON size of a template's documents. */
export const MAX_TEMPLATE_DATA_BYTES = 8 * 1024 * 1024;

