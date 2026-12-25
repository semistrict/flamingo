import type { KeyboardEvent, MouseEvent } from "react";
import { Checkbox } from "../components/checkbox.tsx";
import { Skeleton } from "../components/skeleton.tsx";
import type { Column, TableRow } from "./columns.ts";
import { isSize } from "./values.ts";

export interface BodyProps<Row> {
  rows: readonly TableRow<Row>[];
  columns: readonly Column<Row>[];
  /** Null when rows cannot be selected. */
  selected: ReadonlySet<string> | null;
  onSelect(id: string, on: boolean): void;
  onRowClick?(row: Row): void;
}

export function Body<Row>({ rows, columns, selected, onSelect, onRowClick }: BodyProps<Row>) {
  return (
    <tbody>
      {rows.map((row) => (
        <tr key={row.id} data-selected={selected?.has(row.id) || undefined} {...(onRowClick ? opens(() => onRowClick(row.original)) : {})}>
          {selected ? (
            <td className="fl-table-check">
              <Checkbox aria-label="Select" checked={selected.has(row.id)} onCheckedChange={(on) => onSelect(row.id, on)} />
            </td>
          ) : null}
          {columns.map(({ id, cell, text, value, align }) => (
            <td key={id} className={isSize(value(row.original)) ? "fl-table-size" : undefined} style={{ textAlign: align }}>
              {cell ? cell({ row, getValue: () => value(row.original) }) : text(row.original)}
            </td>
          ))}
        </tr>
      ))}
    </tbody>
  );
}

const CONTROLS = "a, button, input, select, textarea, label, [role=checkbox], [role=switch], [role=menuitem]";

/** Makes a row open something, unless one of the controls in it was meant. */
function opens(open: () => void) {
  return {
    className: "fl-table-opens",
    tabIndex: 0,
    onClick({ target, currentTarget }: MouseEvent<HTMLElement>) {
      // React also tells of clicks in a menu that a cell opened, which is not in the row.
      if (currentTarget.contains(target as Node) && !(target as Element).closest(CONTROLS)) open();
    },
    onKeyDown({ key, target, currentTarget }: KeyboardEvent<HTMLElement>) {
      if (key === "Enter" && target === currentTarget) open();
    },
  };
}

export function LoadingBody({ columns }: { columns: number }) {
  return (
    <tbody>
      {[70, 45, 60, 52].map((width) => (
        <tr key={width}>
          {Array.from({ length: columns }, (_, column) => (
            <td key={column}>
              <Skeleton height={14} width={`${width}%`} />
            </td>
          ))}
        </tr>
      ))}
    </tbody>
  );
}
