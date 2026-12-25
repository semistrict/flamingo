import type { ComponentProps } from "react";
import { classNames } from "../class-names.ts";

export type TableProps = ComponentProps<"table">;

/** A `<table>`, whose children are the usual `<thead>` and `<tbody>`. Where it is too wide, it scrolls by itself. */
export function Table({ className, ...props }: TableProps) {
  return (
    <div className="fl-table-wrap">
      <table {...props} className={classNames("fl-table", className)} />
    </div>
  );
}
