import { parse } from "csv-parse/browser/esm/sync";
import { FlamingoError, isReservedPath, parseCollectionPath, validateDocumentId } from "@flamingo/protocol";

type ColumnType = "number" | "boolean" | "string";
type Cell = string | number | boolean | null;

// Identifiers with leading zeros and values that would lose precision stay text.
function isDecimal(value: string): boolean {
  if (!/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)) return false;
  const number = Number(value);
  const normalized = value.includes(".") ? value.replace(/0+$/, "").replace(/\.$/, "") : value;
  return Math.abs(number) <= Number.MAX_SAFE_INTEGER && String(number) === normalized;
}

function inferType(values: string[]): ColumnType {
  const present = values.filter((v) => v !== "");
  if (!present.length) return "string";
  if (present.every((v) => v === "true" || v === "false")) return "boolean";
  if (present.every(isDecimal)) return "number";
  return "string";
}

export function parseCsvImport(source: string, target: string, options: { idColumn?: string; allText?: boolean } = {}) {
  const collection = parseCollectionPath(target).collectionPath;
  if (isReservedPath(collection)) throw new FlamingoError("INVALID_QUERY", "Choose a user collection for CSV import.");
  let rows: string[][];
  try {
    rows = parse(source, { bom: true, skip_empty_lines: true });
  } catch (error) {
    throw new FlamingoError("INVALID_QUERY", "Invalid CSV. " + (error instanceof Error ? error.message : String(error)));
  }
  const headers = rows.shift()?.map((name) => name.trim());
  if (!headers || !rows.length) throw new FlamingoError("INVALID_QUERY", "CSV needs a header and at least one data row.");
  const invalidHeader = headers.some((name) =>
    !name || name.startsWith("$") || ["__proto__", "prototype", "constructor"].includes(name),
  );
  if (new Set(headers).size !== headers.length || invalidHeader) {
    throw new FlamingoError("INVALID_QUERY", "Use unique, non-empty column names without reserved keys or a leading $.");
  }
  const keyIndex = options.idColumn === undefined ? -1 : headers.indexOf(options.idColumn);
  if (options.idColumn !== undefined && keyIndex === -1) {
    throw new FlamingoError("INVALID_QUERY", "Unknown ID column " + options.idColumn);
  }
  const columns = headers.map((name, i) => ({
    name,
    type: options.allText || keyIndex === i ? "string" : inferType(rows.map((row) => row[i]!)),
  }));
  const seen = new Set<string>();
  const records = rows.map((row, index) => {
    const id = keyIndex < 0 ? undefined : row[keyIndex]!;
    if (id !== undefined) {
      validateDocumentId(id);
      if (seen.has(id)) throw new FlamingoError("INVALID_QUERY", "Duplicate key in CSV data row " + (index + 1) + ".");
      seen.add(id);
    }
    const data: Record<string, Cell> = {};
    columns.forEach(({ name, type }, i) => {
      const value = row[i]!;
      if (value === "" && !options.allText) data[name] = null;
      else if (type === "number") data[name] = Number(value);
      else if (type === "boolean") data[name] = value === "true";
      else data[name] = value;
    });
    return { collection, ...(id !== undefined ? { id } : {}), data };
  });
  return { columns, records };
}
