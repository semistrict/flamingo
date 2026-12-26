import { Card, Empty, Tabs, TabsContent, TabsList, TabsTrigger } from "flamingo/react";
import { DataTable, type DataTableColumn } from "flamingo/table";
import { ISSUES, PULLS, RELEASES } from "@/components/columns";
import type { Activity } from "@/lib/activity";

/** The lists of what is open. There is no `activity` while it loads, or when it could not be loaded. */
export function ActivityLists({ activity, failed }: { activity?: Activity; failed: boolean }) {
  return (
    <Card>
      <Tabs defaultValue="pulls">
        <TabsList aria-label="Repository activity">
          <TabsTrigger value="pulls">Pull requests</TabsTrigger>
          <TabsTrigger value="issues">Issues</TabsTrigger>
          <TabsTrigger value="releases">Releases</TabsTrigger>
        </TabsList>
        <TabsContent value="pulls">
          <List name="pulls" label="Pull requests" empty="No open pull requests" items={activity?.pulls} columns={PULLS} failed={failed} />
        </TabsContent>
        <TabsContent value="issues">
          <List name="issues" label="Issues" empty="No open issues" items={activity?.issues} columns={ISSUES} failed={failed} />
        </TabsContent>
        <TabsContent value="releases">
          <List name="releases" label="Releases" empty="No releases" items={activity?.releases} columns={RELEASES} failed={failed} />
        </TabsContent>
      </Tabs>
    </Card>
  );
}

interface ListProps<Item extends object> {
  name: string;
  label: string;
  empty: string;
  items?: Item[];
  columns: DataTableColumn<Item>[];
  failed: boolean;
}

function List<Item extends object>({ name, label, empty, items, columns, failed }: ListProps<Item>) {
  return (
    <DataTable
      aria-label={label}
      data={failed ? [] : items}
      columns={columns}
      search={`Search ${label.toLowerCase()}`}
      exportAs={`${name}.csv`}
      pageSize={15}
      empty={<Empty>{failed ? "Nothing to show" : empty}</Empty>}
    />
  );
}
