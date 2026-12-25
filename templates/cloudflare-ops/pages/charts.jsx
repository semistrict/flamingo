import { Card, CardContent, CardHeader, CardTitle } from "flamingo/react";
import { Chart } from "flamingo/charts";
import { useInventory } from "./use-inventory.js";

/** A day of traffic by Worker, from the same snapshot as the tables. */
export function Charts({ accountId }) {
  const { records, loading } = useInventory("cf_telemetry", accountId);
  const workers = records.map(({ data }) => data);
  return (
    <div className="charts">
      <Bars title="Requests in a day" workers={loading ? undefined : workers} y="requests" label="Requests" />
      <Bars title="Errors in a day" workers={loading ? undefined : workers.filter(({ errors }) => errors > 0)} y="errors" label="Errors" />
    </div>
  );
}

function Bars({ title, workers, y, label }) {
  if (workers?.length === 0) return null;
  const most = workers?.toSorted((a, b) => b[y] - a[y]).slice(0, 8);
  return (
    <Card>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
      </CardHeader>
      <CardContent>
        <Chart horizontal data={most} x="service" y={y} labels={{ [y]: label }} aria-label={title} />
      </CardContent>
    </Card>
  );
}
