import { useState } from "react";
import { Card, Empty, Input, Row, Stack, Table, Tabs, useViewer } from "flamingo/react";
import { SECTIONS } from "./sections.jsx";
import { useInventory } from "./use-aws.js";

export function Inventory() {
  const viewer = useViewer();
  const [filter, setFilter] = useState("");
  const tabs = SECTIONS.map((section) => ({
    value: section.collection,
    label: section.label,
    content: <Section {...section} filter={filter.trim().toLowerCase()} />,
  }));

  return (
    <Card>
      <div className="fl-card-body">
        <Stack>
          <Tabs tabs={tabs} aria-label="AWS inventory" />
          <Row between>
            <Input
              type="search"
              size="sm"
              className="filter"
              placeholder="Filter services, Lambdas, costs, EC2, or S3…"
              aria-label="Filter AWS resources"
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

function Section({ collection, orderBy, columns, empty, filter }) {
  const { records, loading } = useInventory(collection, { orderBy });
  const shown = records.filter(({ data }) => JSON.stringify(data).toLowerCase().includes(filter));
  if (loading) return null;
  if (!shown.length) {
    return (
      <Empty>
        <strong>{filter ? "Nothing matches the filter" : empty}</strong>
        {!filter && "Sync from AWS to fill this in."}
      </Empty>
    );
  }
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
        {shown.map(({ id, data }) => (
          <tr key={id}>
            {Object.entries(columns).map(([name, cell]) => (
              <td key={name}>{cell(data)}</td>
            ))}
          </tr>
        ))}
      </tbody>
    </Table>
  );
}
