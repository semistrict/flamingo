/* ----------------------------- Operation Accounting ----------------------------- */

export const USAGE_METRICS = [
  "op.read",
  "op.write",
  "op.delete",
  "rt.event",
  "rt.conn_sec",
  "asset.ingress_bytes",
  "asset.storage_byte_hours",
  "asset.egress_ops",
  "mcp.tool_call",
  "api.call",
  "code.execute",
  "binding.open",
] as const;

export type UsageMetric = (typeof USAGE_METRICS)[number];

export interface UsageEvent {
  eventId: string;
  orgId: string;
  databaseId: string | null;
  principalId: string | null;
  sessionId: string | null;
  metric: UsageMetric;
  units: number;
  ts: number;
}

export interface QuotaLease {
  databaseId: string;
  grantedOps: number;
  grantedStorageBytes: number;
  hardLimit: boolean;
  softCapWarning: boolean;
  resetsAt: string;
}

export interface UsageReport {
  orgId: string;
  databaseId?: string;
  periodStart: string;
  periodEnd: string;
  totals: Record<UsageMetric, number>;
  quota: {
    opsLimit: number;
    opsUsed: number;
    opsRemaining: number;
    storageBytesLimit: number;
    storageBytesUsed: number;
    resetsAt: string;
  };
}
