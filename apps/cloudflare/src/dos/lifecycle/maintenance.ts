import type { DatabaseLifecycleDependencies } from "./types.ts";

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
