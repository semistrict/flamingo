import { Card, Empty, Tabs } from "flamingo/react";
import { DataTable } from "flamingo/table";
import { SECTIONS } from "./sections.jsx";

/** The lists of what is open. There is no `activity` while it loads, or when it could not be loaded. */
export function Activity({ activity, failed }) {
  const tabs = SECTIONS.map((section) => ({ value: section.list, label: section.label, content: <Section {...section} items={activity?.[section.list]} failed={failed} /> }));
  return (
    <Card>
      <Tabs tabs={tabs} aria-label="Repository activity" />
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
