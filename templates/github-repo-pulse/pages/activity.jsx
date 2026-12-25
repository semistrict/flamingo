import { Card, Empty, Tabs, TabsContent, TabsList, TabsTrigger } from "flamingo/react";
import { DataTable } from "flamingo/table";
import { SECTIONS } from "./sections.jsx";

/** The lists of what is open. There is no `activity` while it loads, or when it could not be loaded. */
export function Activity({ activity, failed }) {
  return (
    <Card>
      <Tabs defaultValue={SECTIONS[0].list}>
        <TabsList aria-label="Repository activity">
          {SECTIONS.map((section) => (
            <TabsTrigger key={section.list} value={section.list}>
              {section.label}
            </TabsTrigger>
          ))}
        </TabsList>
        {SECTIONS.map((section) => (
          <TabsContent key={section.list} value={section.list}>
            <Section {...section} items={activity?.[section.list]} failed={failed} />
          </TabsContent>
        ))}
      </Tabs>
    </Card>
  );
}

function Section({ label, list, columns, empty, items, failed }) {
  return (
    <DataTable
      aria-label={label}
      data={failed ? [] : items}
      columns={columns}
      search={`Search ${label.toLowerCase()}`}
      exportAs={`${list}.csv`}
      pageSize={15}
      empty={<Empty>{failed ? "Nothing to show" : empty}</Empty>}
    />
  );
}
