import {
  createId,
  FlamingoError,
  parseCollectionPath,
  parseDocumentPath,
  type AuthContext,
  type BatchOperation,
  type RecordEnvelope,
  type TransactionCommit,
} from "@flamingo/protocol";
import { executeWrites } from "./writes/batch-engine.ts";
import { flushPendingWork } from "./writes/post-commit.ts";
import type {
  BatchWriteOptions,
  CreateRecordOptions,
  DatabaseWritesDependencies,
  DeleteRecordOptions,
  UpdateRecordOptions,
} from "./writes/types.ts";

export { resolveCallerDisplayName } from "./writes/markers.ts";
export type {
  BatchWriteOptions,
  CreateRecordOptions,
  DatabaseWritesActivityInput,
  DatabaseWritesDependencies,
  DatabaseWritesMeta,
  DeleteRecordOptions,
  UpdateRecordOptions,
} from "./writes/types.ts";

/**
 * Unified document write & atomic batch pipeline sub-store for `DatabaseDO`:
 * actor/$dbRef/$identity/$secret preparation, Security Rules authorization (including `getAfter`),
 * transactional SQLite writes, `$onDelete` cascades/nullifies, idempotency replay,
 * LiveQuery change dispatch, reserved-collection audit entries, and write/comment activity emission.
 */
export class DatabaseWritesStore {
  private readonly pendingCommentActivity = new Set<Promise<unknown>>();

  constructor(private readonly deps: DatabaseWritesDependencies) {}

  async createRecord(
    auth: AuthContext,
    rawCollection: string,
    rawData: Record<string, unknown>,
    opts?: CreateRecordOptions,
  ): Promise<RecordEnvelope> {
    this.deps.assertOrg(auth);
    const col = parseCollectionPath(rawCollection);
    const id = opts?.id ?? createId("record");
    const { results } = await executeWrites(
      this.deps,
      this.pendingCommentActivity,
      auth,
      [{ op: "create", collection: col.collectionPath, id, data: rawData }],
      {
        idempotencyKey: opts?.idempotencyKey,
        clientMutationId: opts?.clientMutationId,
        _quiet: opts?._quiet,
        _copy: opts?._copy,
        ...(opts?.idempotencyKey
          ? { _idempotencyPayload: { op: "create", col: col.collectionPath, id, rawData } }
          : {}),
      },
    );
    return results[0] as RecordEnvelope;
  }

  async updateRecord(
    auth: AuthContext,
    rawPath: string,
    patch: Record<string, unknown>,
    opts?: UpdateRecordOptions,
  ): Promise<RecordEnvelope> {
    this.deps.assertOrg(auth);
    const parsedDoc = parseDocumentPath(rawPath);
    const { results } = await executeWrites(
      this.deps,
      this.pendingCommentActivity,
      auth,
      [
        {
          op: "update",
          path: parsedDoc.documentPath,
          data: patch,
          ...(opts?.ifVersion !== undefined ? { ifVersion: opts.ifVersion } : {}),
        },
      ],
      {
        idempotencyKey: opts?.idempotencyKey,
        clientMutationId: opts?.clientMutationId,
        _quiet: opts?._quiet,
        _inTransaction: opts?._inTransaction,
        ...(opts?.idempotencyKey
          ? {
              _idempotencyPayload: {
                op: "update",
                path: parsedDoc.documentPath,
                patch,
                ifVersion: opts.ifVersion,
              },
            }
          : {}),
      },
    );
    return results[0] as RecordEnvelope;
  }

  async deleteRecord(
    auth: AuthContext,
    rawPath: string,
    opts?: DeleteRecordOptions,
  ): Promise<{ deleted: true; path: string; commitSeq?: number }> {
    this.deps.assertOrg(auth);
    const parsedDoc = parseDocumentPath(rawPath);
    const { results } = await executeWrites(
      this.deps,
      this.pendingCommentActivity,
      auth,
      [
        {
          op: "delete",
          path: parsedDoc.documentPath,
          ...(opts?.ifVersion !== undefined ? { ifVersion: opts.ifVersion } : {}),
        },
      ],
      {
        idempotencyKey: opts?.idempotencyKey,
        clientMutationId: opts?.clientMutationId,
        _quiet: opts?._quiet,
        ...(opts?.idempotencyKey
          ? { _idempotencyPayload: { op: "delete", path: parsedDoc.documentPath, ifVersion: opts.ifVersion } }
          : {}),
      },
    );
    return results[0] as { deleted: true; path: string; commitSeq?: number };
  }

  async batch(
    auth: AuthContext,
    operations: BatchOperation[],
    opts?: BatchWriteOptions,
  ): Promise<{ results: unknown[]; commitSeq?: number }> {
    return executeWrites(this.deps, this.pendingCommentActivity, auth, operations, opts);
  }

  /**
   * Commit a stored binding's transaction: its operations, atomically, if every document it read is
   * as it was. Bindings only: no Security Rules apply to them, and what this says of the documents
   * read would tell anyone else about ones they may not see.
   */
  async commitTransaction(auth: AuthContext, { operations, reads }: TransactionCommit): Promise<void> {
    if (!auth.bindingId) throw new FlamingoError("INVALID_QUERY", "Only stored bindings have transactions.");
    await executeWrites(this.deps, this.pendingCommentActivity, auth, operations, { reads });
  }

  /** Wait for any in-flight background comment activity fanout scheduled via `waitUntil`. */
  async flushPendingWork(): Promise<void> {
    return flushPendingWork(this.pendingCommentActivity);
  }
}
