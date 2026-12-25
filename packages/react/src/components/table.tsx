import type { ComponentProps } from "react";
import { classNames } from "../class-names.ts";
import { part } from "./part.tsx";

export type TableProps = ComponentProps<"table">;

/** A `<table>`. Where it is too wide, it scrolls by itself. For many records there is `flamingo/table`. */
export function Table({ className, ...props }: TableProps) {
  return (
    <div className="fl-table-wrap">
      <table {...props} className={classNames("fl-table", className)} />
    </div>
  );
}

export const TableHeader = part("TableHeader", "thead");
export const TableBody = part("TableBody", "tbody");
export const TableFooter = part("TableFooter", "tfoot");
export const TableRow = part("TableRow", "tr");
/** The head of a column, or of a row. */
export const TableHead = part("TableHead", "th");
export const TableCell = part("TableCell", "td");
export const TableCaption = part("TableCaption", "caption", "fl-table-caption");
