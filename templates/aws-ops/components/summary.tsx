import { Stat } from "flamingo/react";
import { number, sum, usd } from "@/lib/format";
import { useInventory } from "@/lib/inventory";
import type { Snapshot } from "@/lib/use-aws";

export function Summary({ snapshot }: { snapshot?: Snapshot }) {
  const services = useInventory("aws_services").records;
  const lambdas = useInventory("aws_lambdas").records;
  const instances = useInventory("aws_instances").records;
  const buckets = useInventory("aws_buckets").records;

  const spend = snapshot?.monthlySpendUsd ?? 0;
  const budget = snapshot?.budgetUsd;
  const healthy = services.filter(({ data }) => data.status === "healthy");
  const alarms = sum(services, "alarmsInAlarm");
  const running = instances.filter(({ data }) => data.state === "running");

  return (
    <section className="grid grid-cols-[repeat(auto-fit,minmax(160px,1fr))] gap-3" aria-label="AWS summary">
      <Stat label="MTD Spend" value={usd(spend)} delta={budget ? `${Math.round((spend / budget) * 100)}% of ${usd(budget)} budget` : "Month-to-date"} />
      <Stat label="Service Health" value={`${healthy.length} / ${services.length}`} delta={alarms ? `${alarms} alarm active` : "All alarms clear"} />
      <Stat
        label="Lambda 24h"
        value={number(sum(lambdas, "invocations24h") || lambdas.length)}
        delta={`${lambdas.length} functions · ${number(sum(lambdas, "errors24h"))} errors`}
      />
      <Stat label="EC2 Fleet" value={`${running.length} / ${instances.length}`} delta="Running / total instances" />
      <Stat label="S3 Buckets" value={number(buckets.length)} delta={`${number(sum(buckets, "storageGb"))} GB stored`} />
    </section>
  );
}
