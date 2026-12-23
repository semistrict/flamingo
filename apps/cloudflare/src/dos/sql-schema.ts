/**
 * Schema migrations for Durable Object SQLite storage, run from a DO constructor's one-time
 * `blockConcurrencyWhile()` setup. Each step is idempotent: it only changes what is still old.
 */

function columnNames(sql: SqlStorage, table: string): Set<string> {
  return new Set(sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).toArray().map((c) => c.name));
}

/** Add the columns (`[table, column, type]`) that tables created by earlier versions lack. */
export function addMissingColumns(sql: SqlStorage, columns: ReadonlyArray<readonly [string, string, string]>): void {
  for (const [table, column, type] of columns) {
    if (!columnNames(sql, table).has(column)) sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }
}
