import { useState } from "react";
import { Card, Empty, Input, Row, Stack, Table, Tabs, useViewer } from "flamingo/react";
import { SECTIONS } from "./sections.jsx";

/** `waiting` is what to say while there is no `activity`. */
export function Activity({ activity, waiting }) {
  const viewer = useViewer();
  const [filter, setFilter] = useState("");
  const matches = (item) => JSON.stringify(item).toLowerCase().includes(filter.trim().toLowerCase());
  const tabs = SECTIONS.map(({ label, list, columns, empty }) => ({
    value: list,
    label,
    content: activity ? <Items items={activity[list].filter(matches)} columns={columns} empty={filter ? "Nothing matches the filter" : empty} /> : <Empty>{waiting}</Empty>,
  }));

  return (
    <Card>
      <div className="fl-card-body">
        <Stack>
          <Tabs tabs={tabs} aria-label="Repository activity" />
          <Row between>
            <Input
              type="search"
              size="sm"
              className="filter"
              placeholder="Filter PRs, issues, labels, or releases…"
              aria-label="Filter repository items"
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
            />
            <span className="muted">Signed in as {viewer?.name ?? "a visitor"}</span>
          </Row>
        </Stack>
      </div>
    </Card>
  );
}

function Items({ items, columns, empty }) {
  if (!items.length) return <Empty>{empty}</Empty>;
  return (
    <Table>
      <thead>
        <tr>
          {Object.keys(columns).map((name) => (
            <th key={name}>{name}</th>
          ))}
        </tr>
      </thead>
      <tbody>
        {items.map((item) => (
          <tr key={item.url}>
            {Object.entries(columns).map(([name, cell]) => (
              <td key={name}>{cell(item)}</td>
            ))}
          </tr>
        ))}
      </tbody>
    </Table>
  );
}
