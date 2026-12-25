import { Stat } from "flamingo/react";
import { number } from "./format.js";
import { useInventory } from "./use-inventory.js";

export function Summary({ snapshot, accountId }) {
  const zones = useInventory("cf_zones", accountId).records;
  const workers = useInventory("cf_workers", accountId).records;
  const databases = useInventory("cf_d1", accountId).records;
  const buckets = useInventory("cf_r2", accountId).records;
  const active = zones.filter(({ data }) => data.status === "active");
  const day = snapshot?.analytics24h;

  return (
    <section className="summary" aria-label="Account summary">
      <Stat label="Zones" value={zones.length} delta={`${active.length} active`} />
      <Stat label="Workers" value={workers.length} delta="Deployed scripts" />
      <Stat label="D1 Databases" value={databases.length} delta="Edge SQLite databases" />
      <Stat label="R2 Buckets" value={buckets.length} delta="Object storage buckets" />
      <Stat
        label="24h Requests"
        value={number(day?.requests)}
        delta={day ? `${number(day.errors)} errors · ${number(day.subrequests)} subrequests` : "Workers invocations"}
      />
    </section>
  );
}
