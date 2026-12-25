// The tabs: which collection each one lists, and its columns. A column sorts, searches and exports by its
// field; `cell` is what it shows instead.
import { Badge } from "flamingo/react";
import { number, usd } from "./format.js";

const Count = ({ of, none = "secondary" }) => <Badge variant={of > 0 ? "destructive" : none}>{number(of ?? 0)}</Badge>;
const measured = (value, unit) => <code>{value ? `${number(value)} ${unit}` : "—"}</code>;

export const SECTIONS = [
  {
    label: "Service Health",
    collection: "aws_services",
    empty: "No service checks cached",
    columns: [
      { field: "service", header: "Service", cell: ({ service }) => <strong>{service}</strong> },
      { field: "component", header: "Component" },
      { field: "status", header: "Status", filter: true, cell: ({ status }) => <Badge variant={status === "healthy" ? "success" : "warning"}>{status}</Badge> },
      { field: "alarmsInAlarm", header: "Alarms", cell: ({ alarmsInAlarm }) => <Count of={alarmsInAlarm} /> },
      { field: "p95LatencyMs", header: "p95 Latency", cell: ({ p95LatencyMs }) => measured(p95LatencyMs, "ms") },
      { field: "availabilityPct", header: "Availability", cell: ({ availabilityPct }) => <code>{availabilityPct ? `${availabilityPct.toFixed(2)}%` : "—"}</code> },
    ],
  },
  {
    label: "Lambda Metrics",
    collection: "aws_lambdas",
    empty: "No Lambda functions cached",
    columns: [
      { field: "functionName", header: "Function", cell: ({ functionName }) => <code>{functionName}</code> },
      { field: "runtime", header: "Runtime", filter: true, cell: ({ runtime }) => <Badge variant="info">{runtime}</Badge> },
      { field: "memoryMb", header: "Memory", cell: ({ memoryMb }) => measured(memoryMb, "MB") },
      { field: "invocations24h", header: "24h Invocations" },
      { field: "errors24h", header: "24h Errors", cell: ({ errors24h }) => <Count of={errors24h} none="success" /> },
      { field: "p95DurationMs", header: "p95 Duration", cell: ({ p95DurationMs }) => measured(p95DurationMs, "ms") },
    ],
  },
  {
    label: "Monthly Costs",
    collection: "aws_costs",
    orderBy: [{ field: "currentUsd", dir: "desc" }],
    empty: "No Cost Explorer records cached",
    columns: [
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
      {
        field: "sharePct",
        header: "Share",
        cell: ({ sharePct = 0 }) => (
          <>
            <span className="share" style={{ "--share": `${sharePct}%` }} />
            <code>{sharePct.toFixed(1)}%</code>
          </>
        ),
      },
    ],
  },
  {
    label: "EC2 Instances",
    collection: "aws_instances",
    empty: "No EC2 instances cached",
    columns: [
      { field: "instanceId", header: "Instance", cell: ({ instanceId }) => <code>{instanceId}</code> },
      { field: "name", header: "Name" },
      { field: "instanceType", header: "Type", filter: true, cell: ({ instanceType }) => <code>{instanceType}</code> },
      { field: "az", header: "AZ", cell: ({ az }) => <code>{az}</code> },
      { field: "state", header: "State", filter: true, cell: ({ state }) => <Badge variant={state === "running" ? "success" : "secondary"}>{state}</Badge> },
      { field: "cpuAvgPct", header: "Avg CPU", cell: ({ cpuAvgPct = 0 }) => <code>{cpuAvgPct.toFixed(1)}%</code> },
    ],
  },
  {
    label: "S3 Buckets",
    collection: "aws_buckets",
    empty: "No S3 buckets cached",
    columns: [
      { field: "name", header: "Bucket", cell: ({ name }) => <code>{name}</code> },
      { field: "region", header: "Region", filter: true, cell: ({ region }) => <Badge variant="secondary">{region}</Badge> },
      { field: "storageGb", header: "Storage", cell: ({ storageGb }) => measured(storageGb, "GB") },
      { field: "versioning", header: "Versioning", cell: ({ versioning }) => <Badge variant={versioning === "Enabled" ? "success" : "warning"}>{versioning}</Badge> },
      { field: "encryption", header: "Encryption", cell: ({ encryption }) => <code>{encryption}</code> },
    ],
  },
];
