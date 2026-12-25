// The tabs: which collection each one lists, and what is in its columns.
import { Badge } from "flamingo/react";
import { number, usd } from "./format.js";

const Count = ({ of, none = "neutral" }) => <Badge variant={of > 0 ? "destructive" : none}>{number(of ?? 0)}</Badge>;
const measured = (value, unit) => <code>{value ? `${number(value)} ${unit}` : "—"}</code>;

export const SECTIONS = [
  {
    label: "Service Health",
    collection: "aws_services",
    empty: "No service checks cached",
    columns: {
      Service: (service) => <strong>{service.service}</strong>,
      Component: (service) => service.component,
      Status: (service) => <Badge variant={service.status === "healthy" ? "success" : "warning"}>{service.status}</Badge>,
      Alarms: (service) => <Count of={service.alarmsInAlarm} />,
      "p95 Latency": (service) => measured(service.p95LatencyMs, "ms"),
      Availability: (service) => <code>{service.availabilityPct ? `${service.availabilityPct.toFixed(2)}%` : "—"}</code>,
    },
  },
  {
    label: "Lambda Metrics",
    collection: "aws_lambdas",
    empty: "No Lambda functions cached",
    columns: {
      Function: (lambda) => <code>{lambda.functionName}</code>,
      Runtime: (lambda) => <Badge variant="info">{lambda.runtime}</Badge>,
      Memory: (lambda) => measured(lambda.memoryMb, "MB"),
      "24h Invocations": (lambda) => number(lambda.invocations24h),
      "24h Errors": (lambda) => <Count of={lambda.errors24h} none="success" />,
      "p95 Duration": (lambda) => measured(lambda.p95DurationMs, "ms"),
    },
  },
  {
    label: "Monthly Costs",
    collection: "aws_costs",
    orderBy: [{ field: "currentUsd", dir: "desc" }],
    empty: "No Cost Explorer records cached",
    columns: {
      Service: (cost) => <strong>{cost.service}</strong>,
      "Month-to-Date": (cost) => <code>{usd(cost.currentUsd)}</code>,
      "Prior Month": (cost) => <code>{usd(cost.previousUsd)}</code>,
      Delta: ({ changePct = 0 }) => (
        <Badge variant={changePct > 0 ? "warning" : changePct < 0 ? "success" : "neutral"}>
          {changePct > 0 && "+"}
          {changePct.toFixed(1)}%
        </Badge>
      ),
      Share: ({ sharePct = 0 }) => (
        <>
          <span className="share" style={{ "--share": `${sharePct}%` }} />
          <code>{sharePct.toFixed(1)}%</code>
        </>
      ),
    },
  },
  {
    label: "EC2 Instances",
    collection: "aws_instances",
    empty: "No EC2 instances cached",
    columns: {
      Instance: (instance) => <code>{instance.instanceId}</code>,
      Name: (instance) => instance.name,
      Type: (instance) => <code>{instance.instanceType}</code>,
      AZ: (instance) => <code>{instance.az}</code>,
      State: (instance) => <Badge variant={instance.state === "running" ? "success" : "neutral"}>{instance.state}</Badge>,
      "Avg CPU": ({ cpuAvgPct = 0 }) => <code>{cpuAvgPct.toFixed(1)}%</code>,
    },
  },
  {
    label: "S3 Buckets",
    collection: "aws_buckets",
    empty: "No S3 buckets cached",
    columns: {
      Bucket: (bucket) => <code>{bucket.name}</code>,
      Region: (bucket) => <Badge>{bucket.region}</Badge>,
      Storage: (bucket) => measured(bucket.storageGb, "GB"),
      Versioning: (bucket) => <Badge variant={bucket.versioning === "Enabled" ? "success" : "warning"}>{bucket.versioning}</Badge>,
      Encryption: (bucket) => <code>{bucket.encryption}</code>,
    },
  },
];
