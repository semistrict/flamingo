/**
 * Schema migrations for Durable Object SQLite storage, run from a DO constructor's one-time
 * `blockConcurrencyWhile()` setup. Each step is idempotent: it only changes what is still old.
 */

function tableExists(sql: SqlStorage, table: string): boolean {
  return sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", table).toArray().length > 0;
}

function columnNames(sql: SqlStorage, table: string): Set<string> {
  return new Set(sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).toArray().map((c) => c.name));
}

/** Add the columns (`[table, column, type]`) that tables created by earlier versions lack. */
export function addMissingColumns(sql: SqlStorage, columns: ReadonlyArray<readonly [string, string, string]>): void {
  for (const [table, column, type] of columns) {
    if (!columnNames(sql, table).has(column)) sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }
}

/**
 * Rename table `from` to `to` (and the given `[from, to]` columns) when only the old table exists.
 * Run it before `CREATE TABLE IF NOT EXISTS <to>`. Returns whether it renamed anything.
 */
export function renameTable(
  sql: SqlStorage,
  from: string,
  to: string,
  columns: ReadonlyArray<readonly [string, string]> = [],
): boolean {
  if (!tableExists(sql, from) || tableExists(sql, to)) return false;
  sql.exec(`ALTER TABLE ${from} RENAME TO ${to}`);
  for (const [oldColumn, newColumn] of columns) renameColumn(sql, to, oldColumn, newColumn);
  return true;
}

/** Rename a column of an existing table when only the old column exists. */
export function renameColumn(sql: SqlStorage, table: string, from: string, to: string): void {
  if (!tableExists(sql, table)) return;
  const existing = columnNames(sql, table);
  if (existing.has(from) && !existing.has(to)) sql.exec(`ALTER TABLE ${table} RENAME COLUMN ${from} TO ${to}`);
}
