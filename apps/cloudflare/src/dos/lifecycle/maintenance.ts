import { STORED_TABLES } from "../data-codec.ts";
import { getMetaOrThrow } from "./meta.ts";
import type {
  DatabaseLifecycleDependencies,
  SuperadminRewritePlaintextOptions,
  SuperadminRewritePlaintextResult,
} from "./types.ts";

/**
 * Superadmin-only (guarded by the Worker route): run SQL statements against this database's
 * SQLite storage in one transaction, e.g. for manual data maintenance. Returns each statement's rows.
 */
export async function superadminExecSql(
  deps: DatabaseLifecycleDependencies,
  statements: ReadonlyArray<{ sql: string; params?: unknown[] }>,
): Promise<{ results: Array<Record<string, unknown>[]> }> {
  const results = deps.transactionSync(() =>
    statements.map(({ sql, params }) =>
      deps.sql.exec<Record<string, SqlStorageValue>>(sql, ...((params ?? []) as SqlStorageValue[])).toArray(),
    ),
  );
  // Rules and their compiled form may have changed underneath the cache.
  deps.rulesStore.invalidateCache();
  return { results };
}

/**
 * Superadmin maintenance: decrypt any legacy sealed SQLite BLOB rows (records, change log,
 * checkpoints/parts, logs, audit log, etc.) back to plain text, and rebuild stale indexes/vectors
 * in plain format. Leaves R2 assets, `$secret`s, OAuth tokens, and `_keys` untouched.
 * Safe to call repeatedly until `done` is `true`.
 */
export async function superadminRewritePlaintext(
  deps: DatabaseLifecycleDependencies,
  options?: SuperadminRewritePlaintextOptions,
): Promise<SuperadminRewritePlaintextResult> {
  getMetaOrThrow(deps.sql);
  const maxRows = Math.max(1, Math.min(2000, Math.floor(options?.maxRows ?? 500)));
  const maxIndexBatches = Math.max(1, Math.min(50, Math.floor(options?.maxIndexBatches ?? 10)));
  let rewrittenRows = 0;
  let rewrittenCheckpoints = 0;
  let moreRows = false;

  deps.transactionSync(() => {
    for (const { table, rowKey, columns } of STORED_TABLES) {
      if (table === "_checkpoint_parts") continue;
      if (rewrittenRows >= maxRows) {
        moreRows = true;
        break;
      }
      const blobPredicate = columns.map((c) => `typeof(${c}) = 'blob'`).join(" OR ");
      const limit = maxRows - rewrittenRows + 1;
      const rows = deps.sql
        .exec<Record<string, SqlStorageValue>>(
          `SELECT rowid AS _rowid, ${[...rowKey, ...columns].join(", ")} FROM ${table} WHERE ${blobPredicate} ORDER BY rowid LIMIT ?`,
          limit,
        )
        .toArray();
      if (rows.length > maxRows - rewrittenRows) {
        moreRows = true;
        rows.pop();
      }
      for (const row of rows) {
        const key = rowKey.map((c) => row[c] as string | number);
        const blobCols = columns.filter((c) => row[c] instanceof ArrayBuffer);
        if (blobCols.length === 0) continue;
        const decoded = blobCols.map((c) => deps.codec.column(table, c).decodeText(key, row[c]));
        deps.sql.exec(
          `UPDATE ${table} SET ${blobCols.map((c) => `${c} = ?`).join(", ")} WHERE rowid = ?`,
          ...decoded,
          row._rowid!,
        );
        rewrittenRows++;
      }
    }

    if (!moreRows) {
      const rewritten = deps.checkpoints.rewritePlaintextPartsSync(10);
      rewrittenCheckpoints += rewritten.rewrittenCheckpoints;
      if (rewritten.hasMore) moreRows = true;
    }
  });

  let reindexedBatches = 0;
  let indexesCurrent = deps.indexRebuild.currentSync();
  if (!moreRows && !indexesCurrent) {
    for (let i = 0; i < maxIndexBatches && !indexesCurrent; i++) {
      indexesCurrent = deps.indexRebuild.rebuildBatchSync();
      reindexedBatches++;
    }
    if (!indexesCurrent) deps.scheduleReindex(Date.now());
  }

  return {
    done: !moreRows && indexesCurrent,
    rewrittenRows,
    rewrittenCheckpoints,
    reindexedBatches,
    indexesCurrent,
  };
}
