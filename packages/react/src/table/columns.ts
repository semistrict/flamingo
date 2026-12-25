import type { ReactNode } from "react";
import { authorError } from "../author-error.ts";
import type { NumberFormat } from "../formats/numbers.ts";
import { valueText } from "./values.ts";

export interface TableRow<Row> {
  id: string;
  original: Row;
}

/** What a column's `cell` gets, as in TanStack Table. */
export interface DataTableCell<Row> {
  row: TableRow<Row>;
  /** The value of this column. */
  getValue(): any;
}

export interface DataTableColumn<Row> {
  /** The field with the value; `data.name` for one inside another. */
  accessorKey?: string;
  /** The value, when it is not a field. */
  accessorFn?(row: Row): unknown;
  /** Needed when there is no `accessorKey`. */
  id?: string;
  /** By default the name of the field. */
  header?: string;
  /** What to show. Search, sorting and the exported file go by the value all the same. */
  cell?(info: DataTableCell<Row>): ReactNode;
  /** How its numbers are written: `{ style: "currency", currency: "EUR" }`, or a function. */
  format?: NumberFormat;
  /** Choose among its values above the table. */
  filter?: boolean;
  /** Set it to false for a column that has no order, such as one with buttons. */
  enableSorting?: boolean;
  /** By default numbers are at the right. */
  align?: "left" | "center" | "right";
  width?: number | string;
}

/** A column with all that it leaves out filled in. */
export interface Column<Row> extends Pick<DataTableColumn<Row>, "cell" | "align" | "width"> {
  id: string;
  header: string;
  /** Whether there is anything to sort and to search by, and to export. */
  hasValue: boolean;
  sortable: boolean;
  filter: boolean;
  value(row: Row): unknown;
  /** The value as the table writes it. */
  text(row: Row): string;
}

export function resolveColumns<Row>(columns: readonly DataTableColumn<Row>[], language: string | undefined): Column<Row>[] {
  if (!Array.isArray(columns)) {
    throw authorError('<DataTable> needs columns, a list such as [{ accessorKey: "name", header: "Name" }].');
  }
  return columns.map((column) => {
    const { accessorKey, accessorFn, header, format, cell, align, width } = column;
    const id = column.id ?? accessorKey ?? header;
    if (!id) throw authorError("A column of <DataTable> needs an accessorKey or an id.");
    const value = accessorFn ?? (accessorKey ? fieldReader<Row>(accessorKey) : () => undefined);
    const hasValue = Boolean(accessorFn ?? accessorKey);
    return {
      id,
      header: header ?? (accessorKey ? titleOf(accessorKey) : ""),
      cell,
      align,
      width,
      hasValue,
      sortable: hasValue && column.enableSorting !== false,
      filter: hasValue && column.filter === true,
      value,
      text: (row) => valueText(value(row), format, language),
    };
  });
}

function fieldReader<Row>(path: string): (row: Row) => unknown {
  return (row) => {
    // A field may have a dot in its name.
    if (Object.hasOwn(row as object, path)) return (row as Record<string, unknown>)[path];
    return path.split(".").reduce<any>((value, field) => value?.[field], row);
  };
}

/** `data.dueDate` as `Due date`. */
function titleOf(path: string): string {
  const words = path.slice(path.lastIndexOf(".") + 1).replace(/[_-]+/g, " ").replace(/([a-z\d])([A-Z])/g, (_match, end: string, start: string) => `${end} ${start.toLowerCase()}`);
  return words.charAt(0).toUpperCase() + words.slice(1);
}
