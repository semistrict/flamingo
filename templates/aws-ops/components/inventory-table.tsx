import type { ReactNode } from "react";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle, type LiveOptions, type LiveRecord } from "flamingo/react";
import { DataTable } from "flamingo/table";
import { useInventory, type AwsInventory } from "@/lib/inventory";

interface InventoryTableProps<Name extends keyof AwsInventory> {
  label: string;
  collection: Name;
  orderBy?: LiveOptions["orderBy"];
  /** What to say when there is nothing in it. */
  empty: string;
  /** A column sorts, searches and exports by its field. `cell` is what it shows instead. */
  columns: {
    field: keyof AwsInventory[Name] & string;
    header: string;
    filter?: boolean;
    cell?: (data: AwsInventory[Name]) => ReactNode;
  }[];
}

/** One of the collections, as a table to search, sort and export. */
export function InventoryTable<Name extends keyof AwsInventory>({ label, collection, orderBy, columns, empty }: InventoryTableProps<Name>) {
  const { records, loading } = useInventory(collection, { orderBy });
  return (
    <DataTable<LiveRecord<AwsInventory[Name]>>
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
