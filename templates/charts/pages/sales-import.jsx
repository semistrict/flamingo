import { useState } from "react";
import { Badge, Button, Field, FieldDescription, FieldError, FieldLabel, Input, Sheet, SheetContent, SheetFooter, SheetHeader, SheetTitle, useAction, useSite } from "flamingo/react";
import { parseCsv } from "flamingo/csv";
import { DataTable } from "flamingo/table";

const COLUMNS = [
  { accessorKey: "month", header: "Month" },
  { accessorKey: "online", header: "Online" },
  { accessorKey: "retail", header: "Retail" },
  { id: "problem", header: "", accessorFn: problemOf, cell: ({ getValue }) => getValue() && <Badge variant="destructive">{getValue()}</Badge> },
];

/** What one batch of writes takes: all of them happen, or none. */
const MOST = 100;

/** Shows what is in a file before any of it is stored. A month that is there already, in `known`, gets the numbers of the file. */
export function SalesImport({ open, onClose, known }) {
  const { db } = useSite();
  const [rows, setRows] = useState([]);
  const wrong = rows.filter(problemOf).length;
  const problem = wrong > 0 ? `${wrong} of ${rows.length} rows need correcting in the file` : rows.length > MOST && `Up to ${MOST} months at a time`;

  const close = () => {
    setRows([]);
    onClose();
  };
  const save = useAction(
    async () => {
      const sales = db.collection("sales");
      await db.batch(
        rows.map(({ month, online, retail }) => {
          const data = { month, online: Number(online), retail: Number(retail) };
          return known.has(month) ? sales.opUpdate(month, data) : sales.opCreate(data, { id: month });
        }),
      );
      close();
    },
    { success: "Imported" },
  );

  return (
    <Sheet open={open} onOpenChange={close}>
      <SheetContent>
        <SheetHeader>
          <SheetTitle>Import sales</SheetTitle>
        </SheetHeader>
        <Field>
          <FieldLabel>CSV file</FieldLabel>
          <Input type="file" accept=".csv" onChange={async (event) => setRows(parseCsv(await event.target.files[0].text()))} />
          <FieldDescription>With the columns month (2026-03), online and retail</FieldDescription>
          <FieldError>{problem}</FieldError>
        </Field>
        {rows.length > 0 && <DataTable aria-label="Rows of the file" data={rows} columns={COLUMNS} pageSize={24} />}
        <SheetFooter>
          <Button disabled={!rows.length || Boolean(problem) || save.pending} onClick={() => save.run()}>
            {rows.length ? `Import ${rows.length} months` : "Import"}
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}

const isAmount = (text) => text?.trim() && Number(text) >= 0;

function problemOf({ month, online, retail }) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return "Month?";
  if (!isAmount(online)) return "Online?";
  if (!isAmount(retail)) return "Retail?";
  return "";
}
