import { Card, Empty, EmptyDescription, EmptyHeader, EmptyTitle, Tabs, TabsContent, TabsList, TabsTrigger, useViewer } from "flamingo/react";
import { DataTable } from "flamingo/table";
import { SECTIONS } from "./sections.jsx";
import { useInventory } from "./use-inventory.js";

export function Inventory({ accountId }) {
  const viewer = useViewer();
  return (
    <Card>
      <Tabs defaultValue={SECTIONS[0].collection}>
        <TabsList aria-label="Cloudflare inventory">
          {SECTIONS.map((section) => (
            <TabsTrigger key={section.collection} value={section.collection}>
              {section.label}
            </TabsTrigger>
          ))}
        </TabsList>
        {SECTIONS.map((section) => (
          <TabsContent key={section.collection} value={section.collection}>
            <Section {...section} accountId={accountId} />
          </TabsContent>
        ))}
      </Tabs>
      <p className="muted">Signed in as {viewer?.name ?? "a visitor"}</p>
    </Card>
  );
}

function Section({ label, collection, accountId, columns, empty }) {
  const { records, loading } = useInventory(collection, accountId);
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
            <EmptyDescription>Sync from Cloudflare to fill this in.</EmptyDescription>
          </EmptyHeader>
        </Empty>
      }
    />
  );
}
