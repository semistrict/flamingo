import { Card, Empty, Tabs, useViewer } from "flamingo/react";
import { DataTable } from "flamingo/table";
import { SECTIONS } from "./sections.jsx";
import { useInventory } from "./use-aws.js";

export function Inventory() {
  const viewer = useViewer();
  const tabs = SECTIONS.map((section) => ({ value: section.collection, label: section.label, content: <Section {...section} /> }));

  return (
    <Card>
      <Tabs tabs={tabs} aria-label="AWS inventory" />
      <p className="muted">Signed in as {viewer?.name ?? "a visitor"}</p>
    </Card>
  );
}

function Section({ label, collection, orderBy, columns, empty }) {
  const { records, loading } = useInventory(collection, { orderBy });
  return (
    <DataTable
      aria-label={label}
      data={loading ? undefined : records}
      columns={columns.map(({ field, cell, ...column }) => ({ ...column, accessorKey: `data.${field}`, cell: cell && (({ row }) => cell(row.original.data)) }))}
      search={`Search ${label}`}
      exportAs={`${collection}.csv`}
      empty={
        <Empty>
          <strong>{empty}</strong>
          Sync from AWS to fill this in.
        </Empty>
      }
    />
  );
}
