import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { FlamingoError } from "@flamingo/protocol";
import type { EvalTask } from "../task.ts";
import type { SeedDocument } from "../world.ts";
import { repeatable } from "./random.ts";

const CUSTOMER = "cust_042";
const random = repeatable(3);
/** Past the 5,000 documents a query without an index may read. */
const orders: SeedDocument[] = Array.from({ length: 5_200 }, (_, i) => ({
  id: `order_${String(i + 1).padStart(5, "0")}`,
  data: {
    customerId: `cust_${String(1 + Math.floor(random() * 180)).padStart(3, "0")}`,
    total: 10 + Math.floor(random() * 900),
  },
}));
const expected = orders.filter(({ data }) => data.customerId === CUSTOMER).length;

export const ordersLookup: EvalTask = {
  id: "orders-lookup",
  covers: "Self-healing errors: SCAN_LIMIT_EXCEEDED leads an agent to declare and deploy the index.",
  prompt: `Looking up a customer's orders in our Flamingo site orders-lookup has stopped working: finding the records in \`orders\` with a given \`customerId\` fails. Please fix that for everyone, and tell me how many orders customer ${CUSTOMER} has.`,
  members: [{ handle: "maya", name: "Maya Chen" }],
  setup: (world) => world.seed("orders", orders),

  async grade(world, checks, answer) {
    await checks.check("a member finds a customer's orders", async () => {
      const { records } = await onceIndexed(() =>
        world.as("maya").collection("orders").query({ where: { customerId: CUSTOMER }, limit: 100 }),
      );
      assert.equal(records.length, expected);
    });
    await checks.check("no order was removed", async () => {
      const site = await world.emulator
        .asUser("owner")
        .mcpCall<{ collections: Array<{ path: string; count: number }> }>("site_inspect", {
          siteId: world.emulator.siteId,
        });
      assert.equal(site.collections.find(({ path }) => path === "orders")?.count, orders.length);
    });
    await checks.check("the answer gives the number of orders", () => {
      assert.match(answer, new RegExp(`\\b${expected}\\b`));
    });
  },

  async solve(world) {
    await world.deploy("Index orders by customer", {
      "flamingo.jsonc": JSON.stringify({
        schemaVersion: 1,
        name: "orders-lookup",
        indexedFields: [{ match: "orders/{order}", fields: ["customerId"] }],
      }),
    });
    return `${CUSTOMER} has ${expected} orders.`;
  },
};

/** A new index is built in the background, and queries it would answer are refused until it is done. */
async function onceIndexed<T>(query: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    try {
      return await query();
    } catch (err) {
      if (!(err instanceof FlamingoError) || err.code !== "INDEX_REBUILDING" || Date.now() > deadline) throw err;
      await sleep(100);
    }
  }
}
