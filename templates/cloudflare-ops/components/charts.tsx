import { Card, CardContent, CardHeader, CardTitle } from "flamingo/react";
import { Chart } from "flamingo/charts";
import { useInventory, type CloudflareInventory } from "@/lib/inventory";

type Traffic = CloudflareInventory["cf_telemetry"];

/** A day of traffic by Worker, from the same snapshot as the tables. */
export function Charts({ accountId }: { accountId?: string }) {
  const { records, loading } = useInventory("cf_telemetry", accountId);
  const workers = loading ? undefined : records.map(({ data }) => data);
  return (
    <div className="grid items-start gap-4 lg:grid-cols-2">
      <Most title="Requests in a day" workers={workers} of="requests" label="Requests" />
      <Most title="Errors in a day" workers={workers?.filter(({ errors }) => errors > 0)} of="errors" label="Errors" />
    </div>
  );
}

function Most({ title, workers, of, label }: { title: string; workers?: Traffic[]; of: "requests" | "errors"; label: string }) {
  if (workers?.length === 0) return null;
  const most = workers?.toSorted((a, b) => b[of] - a[of]).slice(0, 8);
  return (
    <Card>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
      </CardHeader>
      <CardContent>
        <Chart horizontal data={most} x="service" y={of} labels={{ [of]: label }} aria-label={title} />
      </CardContent>
    </Card>
  );
}
