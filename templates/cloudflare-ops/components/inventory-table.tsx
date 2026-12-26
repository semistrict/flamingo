import type { ReactNode } from "react";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle, type LiveRecord } from "flamingo/react";
import { DataTable } from "flamingo/table";
import { useInventory, type CloudflareInventory } from "@/lib/inventory";

interface InventoryTableProps<Name extends keyof CloudflareInventory> {
  label: string;
  collection: Name;
  accountId?: string;
  /** What to say when there is nothing in it. */
  empty: string;
  /** A column sorts, searches and exports by its field. `cell` is what it shows instead. */
  columns: {
    field: keyof CloudflareInventory[Name] & string;
    header: string;
    filter?: boolean;
    cell?: (data: CloudflareInventory[Name]) => ReactNode;
  }[];
}

/** One of the collections, as a table to search, sort and export. */
export function InventoryTable<Name extends keyof CloudflareInventory>({ label, collection, accountId, columns, empty }: InventoryTableProps<Name>) {
  const { records, loading } = useInventory(collection, accountId);
  return (
    <DataTable<LiveRecord<CloudflareInventory[Name]>>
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
