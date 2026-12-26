import type { ReactNode } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "flamingo/react";
import { Chart } from "flamingo/charts";
import { useInventory } from "@/lib/inventory";

/** What costs the most and what is called the most, from the same snapshot as the tables. */
export function Charts() {
  const costs = useInventory("aws_costs", { orderBy: [{ field: "currentUsd", dir: "desc" }], limit: 8 });
  const lambdas = useInventory("aws_lambdas", { orderBy: [{ field: "invocations24h", dir: "desc" }], limit: 8 });
  return (
    <div className="grid items-start gap-4 lg:grid-cols-2">
      <ChartCard title="Spend by service" isEmpty={isEmpty(costs)}>
        <Chart
          horizontal
          aria-label="Spend by service"
          data={costs.loading ? undefined : costs.records.map(({ data }) => data)}
          x="service"
          y={["currentUsd", "previousUsd"]}
          labels={{ currentUsd: "This month", previousUsd: "Last month" }}
          format={{ style: "currency", currency: "USD" }}
        />
      </ChartCard>
      <ChartCard title="Lambda calls in a day" isEmpty={isEmpty(lambdas)}>
        <Chart
          horizontal
          aria-label="Lambda calls in a day"
          data={lambdas.loading ? undefined : lambdas.records.map(({ data }) => data)}
          x="functionName"
          y="invocations24h"
          labels={{ invocations24h: "Calls" }}
        />
      </ChartCard>
    </div>
  );
}

/** Whether there are none: an account without any, or a role that may not read them. */
const isEmpty = ({ loading, records }: { loading: boolean; records: readonly unknown[] }) => !loading && records.length === 0;

function ChartCard({ title, isEmpty, children }: { title: string; isEmpty: boolean; children: ReactNode }) {
  if (isEmpty) return null;
  return (
    <Card>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
      </CardHeader>
      <CardContent>{children}</CardContent>
    </Card>
  );
}
