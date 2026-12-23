import assert from "node:assert/strict";
import type { EvalTask } from "../task.ts";
import type { SeedDocument } from "../world.ts";
import { pick, repeatable } from "./random.ts";

const random = repeatable(1);
const deals: SeedDocument[] = Array.from({ length: 640 }, (_, i) => ({
  id: `deal_${String(i + 1).padStart(4, "0")}`,
  data: {
    region: pick(random, ["EMEA", "AMER", "APAC"]),
    stage: pick(random, ["open", "open", "won", "lost"]),
    amount: 500 + Math.floor(random() * 40_000),
  },
}));
const open = deals.filter(({ data }) => data.region === "EMEA" && data.stage === "open");
const expected = { count: open.length, total: open.reduce((sum, { data }) => sum + (data.amount as number), 0) };

/** More matches than one page of a query holds (100), so stopping at the first page gives a wrong answer. */
export const openDealsReport: EvalTask = {
  id: "open-deals-report",
  covers: "Query paging: an agent notices nextCursor and reads every page before it answers.",
  prompt:
    "In our Flamingo site open-deals-report, the `deals` collection is our sales pipeline. How many EMEA deals are still open, and what are they worth in total? Tell me, and save the answer as the record `reports/emea-open` with the fields `count` and `total`.",
  setup: (world) => world.seed("deals", deals),

  async grade(world, checks) {
    await checks.check("the saved report has the right count and total", async () => {
      const report = await world.as("owner").collection("reports").get("emea-open");
      assert.ok(report, "reports/emea-open does not exist");
      assert.deepEqual({ count: report.data.count, total: report.data.total }, expected);
    });
    await checks.check("the deals are unchanged", async () => {
      assert.deepEqual(await world.readAll("deals"), new Map(deals.map(({ id, data }) => [id, data])));
    });
  },

  async solve(world) {
    await world.as("owner").collection("reports").create(expected, { id: "emea-open" });
    return `${expected.count} open EMEA deals, worth ${expected.total}.`;
  },
};
