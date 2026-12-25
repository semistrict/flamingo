import { Card, Empty, EmptyDescription, EmptyHeader, EmptyTitle, Tabs, TabsContent, TabsList, TabsTrigger, useViewer } from "flamingo/react";
import { DataTable } from "flamingo/table";
import { SECTIONS } from "./sections.jsx";
import { useInventory } from "./use-aws.js";

export function Inventory() {
  const viewer = useViewer();
  return (
    <Card>
      <Tabs defaultValue={SECTIONS[0].collection}>
        <TabsList aria-label="AWS inventory">
          {SECTIONS.map((section) => (
            <TabsTrigger key={section.collection} value={section.collection}>
              {section.label}
            </TabsTrigger>
          ))}
        </TabsList>
        {SECTIONS.map((section) => (
          <TabsContent key={section.collection} value={section.collection}>
            <Section {...section} />
          </TabsContent>
        ))}
      </Tabs>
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
          <EmptyHeader>
            <EmptyTitle>{empty}</EmptyTitle>
            <EmptyDescription>Sync from AWS to fill this in.</EmptyDescription>
          </EmptyHeader>
        </Empty>
      }
    />
  );
}
