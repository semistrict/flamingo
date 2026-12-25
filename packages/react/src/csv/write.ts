export interface CsvColumn<Row> {
  /** What the first line calls it. */
  header: string;
  value(row: Row): unknown;
}

/**
 * Rows as a CSV file, for `site.download(toCsv(rows), "orders.csv")`. The columns are the fields of
 * the rows, in the order they first appear, unless `columns` says which.
 *
 * Spreadsheets run a text such as `=HYPERLINK(…)` as a formula, whoever wrote it. Such texts get a
 * `'` in front, which spreadsheets take for "this is text".
 */
export function toCsv<Row extends object>(rows: readonly Row[], columns: readonly CsvColumn<Row>[] = fieldsOf(rows)): string {
  const lines = [columns.map(({ header }) => header), ...rows.map((row) => columns.map(({ value }) => value(row)))];
  // Excel takes a file for UTF-8 only with this mark at its start.
  return `\uFEFF${lines.map((line) => line.map(written).join(",")).join("\r\n")}\r\n`;
}

function fieldsOf<Row extends object>(rows: readonly Row[]): CsvColumn<Row>[] {
  const names = new Set(rows.flatMap((row) => Object.keys(row)));
  return [...names].map((name) => ({ header: name, value: (row) => (row as Record<string, unknown>)[name] }));
}

function written(value: unknown): string {
  const text = isRunAsFormula(value) ? `'${value}` : textOf(value);
  return /[",\r\n]|^\s|\s$/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/** Numbers and phone numbers may start with a sign. */
const isRunAsFormula = (value: unknown) => typeof value === "string" && /^[=@\t\r+-]/.test(value) && !/^[+-][\d\s().,/-]*$/.test(value);

function textOf(value: unknown): string {
  if (value == null) return "";
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? "" : value.toISOString();
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}
