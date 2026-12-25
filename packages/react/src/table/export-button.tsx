import { Button } from "../components/button.tsx";
import { Icon } from "../components/icon.tsx";
import { toCsv } from "../csv/write.ts";
import { useAction } from "../hooks/use-action.ts";
import { useSite } from "../hooks/use-site.ts";
import type { Column, TableRow } from "./columns.ts";

export interface ExportButtonProps<Row> {
  filename: string;
  rows: readonly TableRow<Row>[];
  columns: readonly Column<Row>[];
  disabled: boolean;
}

/** Saves the values themselves, which a spreadsheet can count with, not as the table writes them. */
export function ExportButton<Row>({ filename, rows, columns, disabled }: ExportButtonProps<Row>) {
  const { site } = useSite();
  const save = useAction(() => {
    const values = columns.filter(({ hasValue }) => hasValue).map(({ header, value }) => ({ header, value: ({ original }: TableRow<Row>) => value(original) }));
    return site.download(toCsv(rows, values), filename, "text/csv");
  });
  return (
    <Button variant="outline" className="fl-data-table-export" disabled={disabled || save.pending} onClick={() => save.run()}>
      <Icon name="download" /> Export
    </Button>
  );
}
