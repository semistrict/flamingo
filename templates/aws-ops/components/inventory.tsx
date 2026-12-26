import { Badge, Card, Tabs, TabsContent, TabsList, TabsTrigger } from "flamingo/react";
import { InventoryTable } from "@/components/inventory-table";
import { number, usd } from "@/lib/format";

/** All that a sync finds, a tab for each kind. */
export function Inventory() {
  return (
    <Card>
      <Tabs defaultValue="Service Health">
        <TabsList aria-label="AWS inventory">
          {Object.keys(TABLES).map((label) => (
            <TabsTrigger key={label} value={label}>
              {label}
            </TabsTrigger>
          ))}
        </TabsList>
        {Object.entries(TABLES).map(([label, Table]) => (
          <TabsContent key={label} value={label}>
            <Table label={label} />
          </TabsContent>
        ))}
      </Tabs>
    </Card>
  );
}

const TABLES = {
  "Service Health": Services,
  "Lambda Metrics": Lambdas,
  "Monthly Costs": Costs,
  "EC2 Instances": Instances,
  "S3 Buckets": Buckets,
};

function Services({ label }: { label: string }) {
  return (
    <InventoryTable
      label={label}
      collection="aws_services"
      empty="No service checks cached"
      columns={[
        { field: "service", header: "Service", cell: ({ service }) => <strong>{service}</strong> },
        { field: "component", header: "Component" },
        { field: "status", header: "Status", filter: true, cell: ({ status }) => <Badge variant={status === "healthy" ? "success" : "warning"}>{status}</Badge> },
        { field: "alarmsInAlarm", header: "Alarms", cell: ({ alarmsInAlarm }) => <Problems count={alarmsInAlarm} none="secondary" /> },
        { field: "p95LatencyMs", header: "p95 Latency", cell: ({ p95LatencyMs }) => measured(p95LatencyMs, "ms") },
        { field: "availabilityPct", header: "Availability", cell: ({ availabilityPct }) => <code>{availabilityPct ? `${availabilityPct.toFixed(2)}%` : "—"}</code> },
      ]}
    />
  );
}

function Lambdas({ label }: { label: string }) {
  return (
    <InventoryTable
      label={label}
      collection="aws_lambdas"
      empty="No Lambda functions cached"
      columns={[
        { field: "functionName", header: "Function", cell: ({ functionName }) => <code>{functionName}</code> },
        { field: "runtime", header: "Runtime", filter: true, cell: ({ runtime }) => <Badge variant="info">{runtime}</Badge> },
        { field: "memoryMb", header: "Memory", cell: ({ memoryMb }) => measured(memoryMb, "MB") },
        { field: "invocations24h", header: "24h Invocations" },
        { field: "errors24h", header: "24h Errors", cell: ({ errors24h }) => <Problems count={errors24h} none="success" /> },
        { field: "p95DurationMs", header: "p95 Duration", cell: ({ p95DurationMs }) => measured(p95DurationMs, "ms") },
      ]}
    />
  );
}

function Costs({ label }: { label: string }) {
  return (
    <InventoryTable
      label={label}
      collection="aws_costs"
      orderBy={[{ field: "currentUsd", dir: "desc" }]}
      empty="No Cost Explorer records cached"
      columns={[
        { field: "service", header: "Service", cell: ({ service }) => <strong>{service}</strong> },
        { field: "currentUsd", header: "Month-to-Date", cell: ({ currentUsd }) => <code>{usd(currentUsd)}</code> },
        { field: "previousUsd", header: "Prior Month", cell: ({ previousUsd }) => <code>{usd(previousUsd)}</code> },
        {
          field: "changePct",
          header: "Delta",
          cell: ({ changePct = 0 }) => (
            <Badge variant={changePct > 0 ? "warning" : changePct < 0 ? "success" : "secondary"}>
              {changePct > 0 && "+"}
              {changePct.toFixed(1)}%
            </Badge>
          ),
        },
        { field: "sharePct", header: "Share", cell: ({ sharePct = 0 }) => <Share percent={sharePct} /> },
      ]}
    />
  );
}

function Instances({ label }: { label: string }) {
  return (
    <InventoryTable
      label={label}
      collection="aws_instances"
      empty="No EC2 instances cached"
      columns={[
        { field: "instanceId", header: "Instance", cell: ({ instanceId }) => <code>{instanceId}</code> },
        { field: "name", header: "Name" },
        { field: "instanceType", header: "Type", filter: true, cell: ({ instanceType }) => <code>{instanceType}</code> },
        { field: "az", header: "AZ", cell: ({ az }) => <code>{az}</code> },
        { field: "state", header: "State", filter: true, cell: ({ state }) => <Badge variant={state === "running" ? "success" : "secondary"}>{state}</Badge> },
        { field: "cpuAvgPct", header: "Avg CPU", cell: ({ cpuAvgPct = 0 }) => <code>{cpuAvgPct.toFixed(1)}%</code> },
      ]}
    />
  );
}

function Buckets({ label }: { label: string }) {
  return (
    <InventoryTable
      label={label}
      collection="aws_buckets"
      empty="No S3 buckets cached"
      columns={[
        { field: "name", header: "Bucket", cell: ({ name }) => <code>{name}</code> },
        { field: "region", header: "Region", filter: true, cell: ({ region }) => <Badge variant="secondary">{region}</Badge> },
        { field: "storageGb", header: "Storage", cell: ({ storageGb }) => measured(storageGb, "GB") },
        { field: "versioning", header: "Versioning", cell: ({ versioning }) => <Badge variant={versioning === "Enabled" ? "success" : "warning"}>{versioning}</Badge> },
        { field: "encryption", header: "Encryption", cell: ({ encryption }) => <code>{encryption}</code> },
      ]}
    />
  );
}

/** How many alarms or errors there are, red when there are any. */
function Problems({ count = 0, none }: { count?: number; none: "secondary" | "success" }) {
  return <Badge variant={count > 0 ? "destructive" : none}>{number(count)}</Badge>;
}

/** A share of the whole, as a bar. */
function Share({ percent }: { percent: number }) {
  return (
    <span className="flex items-center gap-2">
      <span className="h-1.5 w-24 overflow-hidden rounded-full bg-muted">
        <span className="block h-full rounded-full bg-primary transition-[width] duration-500 ease-soft" style={{ width: `${percent}%` }} />
      </span>
      <code>{percent.toFixed(1)}%</code>
    </span>
  );
}

function measured(value: number | undefined, unit: string) {
  return <code>{value ? `${number(value)} ${unit}` : "—"}</code>;
}
