import { useLive, type LiveOptions } from "flamingo/react";

/** What a sync finds, by the collection that the AWS_OPS binding writes it to. */
export interface AwsInventory {
  aws_services: { service: string; component: string; status: string; alarmsInAlarm?: number; p95LatencyMs?: number; availabilityPct?: number };
  aws_lambdas: { functionName: string; runtime: string; memoryMb: number; invocations24h: number; errors24h: number; p95DurationMs?: number };
  aws_costs: { service: string; month: string; currentUsd: number; previousUsd: number; changePct?: number; sharePct?: number };
  aws_instances: { instanceId: string; name: string; instanceType: string; az: string; state: string; cpuAvgPct?: number };
  aws_buckets: { name: string; region: string; storageGb?: number; versioning: string; encryption: string };
}

/** What the last sync found in one of the collections. */
export const useInventory = <Name extends keyof AwsInventory>(collection: Name, options?: LiveOptions) =>
  useLive<AwsInventory[Name]>(collection, { limit: 200, ...options });
