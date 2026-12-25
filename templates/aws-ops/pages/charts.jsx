import { Card, CardContent, CardHeader, CardTitle } from "flamingo/react";
import { Chart } from "flamingo/charts";
import { useInventory } from "./use-aws.js";

/** What costs the most and what is called the most, from the same snapshot as the tables. */
export function Charts() {
  const costs = useInventory("aws_costs", { orderBy: [{ field: "currentUsd", dir: "desc" }], limit: 8 });
  const lambdas = useInventory("aws_lambdas", { orderBy: [{ field: "invocations24h", dir: "desc" }], limit: 8 });
  return (
    <div className="charts">
      <Bars title="Spend by service" of={costs} x="service" y={["currentUsd", "previousUsd"]} labels={{ currentUsd: "This month", previousUsd: "Last month" }} format={{ style: "currency", currency: "USD" }} />
      <Bars title="Lambda calls in a day" of={lambdas} x="functionName" y="invocations24h" labels={{ invocations24h: "Calls" }} />
    </div>
  );
}

function Bars({ title, of: { records, loading }, ...chart }) {
  // An account without any, or a role that may not read them.
  if (!loading && records.length === 0) return null;
  return (
    <Card>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
      </CardHeader>
      <CardContent>
        <Chart horizontal data={loading ? undefined : records.map(({ data }) => data)} aria-label={title} {...chart} />
      </CardContent>
    </Card>
  );
}
