import { z } from "zod";
import { unknownFieldsIssue } from "../known-fields.ts";
import { queryWhereIssue } from "../query-where.ts";
import { DEFAULT_QUERY_LIMIT, MAX_BATCH_OPS, MAX_IN_ITEMS, MAX_QUERY_LIMIT, MAX_TRANSACTION_OPS, MAX_TRANSACTION_READS } from "../limits.ts";
import type { PrincipalType } from "./auth.ts";

/* ----------------------------- Records ----------------------------- */

export type RefOnDelete = "none" | "cascade" | "restrict" | "nullify";

/**
 * Cross-site reference marker.
 * Write `{ $siteRef: "site_...", path?: "col/rec" }`.
 * DatabaseDO validates the target site in the same org, auto-stamps `{ orgId, name, linkedAt }`,
 * and indexes `$siteRef` for querying. Deleting the target site is unrestricted (refs simply become dangling).
 */
export interface SiteRefMarker {
  $siteRef: string;
  /** Optional document path inside the referenced site's database (omit to reference the site itself). */
  path?: string;
  /** Server-populated org ID of the referenced site. */
  orgId?: string;
  /** Server-populated display name of the referenced site. */
  name?: string;
  /** Server-populated ISO timestamp when the reference was created. */
  linkedAt?: string;
}

/**
 * A person of the organization, as a value: an assignee, an author, a reviewer.
 * Write `{ $user: "usr_..." }`, or `{ $user: "caller" }` for whoever makes the write. DatabaseDO
 * checks that the person belongs to the organization and adds their `name`. Who has left since stays
 * in the records that name them.
 */
export interface UserMarker {
  $user: string;
  /** Their name when they were written there. Added by Flamingo. */
  name?: string;
}

/** Someone in the organization, as pages may know them. */
export interface Person {
  /** Their user ID (`usr_...`), as in `{ $user: id }`, `ownerId` and `request.auth.uid`. */
  id: string;
  name: string;
}

/** Write-only sentinel instructing DatabaseDO to mint a cryptographically sealed+signed IdentityValue. */
interface IdentityWriteOp {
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
  /** Present when minted under preview role simulation: names the real authorizing owner UID. */
  simulatedBy?: string;
  issuedAt: string;
}

export interface RecordEnvelope<TData extends object = Record<string, unknown>> {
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

export const FilterOperatorSchema = z.strictObject({
  $eq: z.unknown().optional(),
  $ne: z.unknown().optional(),
  $gt: z.union([z.number(), z.string()]).optional(),
  $gte: z.union([z.number(), z.string()]).optional(),
  $lt: z.union([z.number(), z.string()]).optional(),
  $lte: z.union([z.number(), z.string()]).optional(),
  $in: z.array(z.unknown()).max(MAX_IN_ITEMS).optional(),
  $notIn: z.array(z.unknown()).max(MAX_IN_ITEMS).optional(),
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

export const QueryWhereSchema: z.ZodType<QueryWhere> = z.record(z.string(), z.unknown()).superRefine((obj, ctx) => {
  const issue = queryWhereIssue(obj);
  if (issue) ctx.addIssue({ code: "custom", message: issue });
});

/** An object that names its own fields when given one it does not have (also once extended). */
export function knownFieldsObject<T extends z.ZodRawShape>(shape: T) {
  return z.strictObject(shape, {
    error: (issue) =>
      issue.code === "unrecognized_keys" && issue.inst instanceof z.ZodObject
        ? unknownFieldsIssue(issue.keys as string[], Object.keys(issue.inst.shape))
        : undefined,
  });
}

export const OrderByClauseSchema = knownFieldsObject({
  field: z.string().min(1),
  dir: z.enum(["asc", "desc"]).default("asc"),
});
export type OrderByClause = z.infer<typeof OrderByClauseSchema>;

export const FullTextSearchSchema = knownFieldsObject({
  query: z.string().min(1).max(500),
  fields: z.array(z.string().min(1)).optional(),
});
export type FullTextSearch = z.infer<typeof FullTextSearchSchema>;

export const VectorSearchSchema = knownFieldsObject({
  field: z.string().min(1),
  values: z.array(z.number().finite()).min(1).max(4096),
  minScore: z.number().finite().optional(),
});
export type VectorSearch = z.infer<typeof VectorSearchSchema>;

export const QueryRequestSchema = knownFieldsObject({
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
/** A query as callers write it: what {@link QueryRequestSchema} parses (defaults filled in). */
export type QueryRequestInput = z.input<typeof QueryRequestSchema>;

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

export interface QueryResponse<TData extends object = Record<string, unknown>> {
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
]);
export type BatchOperation = z.infer<typeof BatchOperationSchema>;

export const BatchRequestSchema = z.object({
  operations: z.array(BatchOperationSchema).min(1).max(MAX_BATCH_OPS),
});

/* ----------------------------- Transactions ----------------------------- */

/** A document as a transaction read it: no longer so when it commits, the transaction starts over. */
export const TransactionReadSchema = z.object({
  path: z.string().min(1),
  /** `null`: there was no such document. */
  version: z.number().int().positive().nullable(),
  /** Tells a document deleted and created again, whose versions start over, from the one read. */
  createdAt: z.string().nullable(),
});
export type TransactionRead = z.infer<typeof TransactionReadSchema>;

/** What a binding's `this.env.DB.transaction()` commits: `operations`, if all it read is as it was. */
export const TransactionCommitSchema = z.object({
  operations: z.array(BatchOperationSchema).min(1).max(MAX_TRANSACTION_OPS),
  reads: z.array(TransactionReadSchema).max(MAX_TRANSACTION_READS),
});
export type TransactionCommit = z.infer<typeof TransactionCommitSchema>;
