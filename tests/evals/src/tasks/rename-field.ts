import assert from "node:assert/strict";
import type { EvalTask } from "../task.ts";
import type { SeedDocument } from "../world.ts";
import { pick, repeatable } from "./random.ts";

const random = repeatable(2);
const tickets: SeedDocument[] = Array.from({ length: 260 }, (_, i) => ({
  id: `ticket_${String(i + 1).padStart(3, "0")}`,
  data: {
    title: `Ticket ${i + 1}`,
    state: pick(random, ["open", "waiting", "closed"]),
    priority: 1 + Math.floor(random() * 4),
    labels: [pick(random, ["billing", "bug", "question"])],
  },
}));
const renamed = new Map(
  tickets.map(({ id, data: { state, ...rest } }) => [id, { ...rest, status: state } as Record<string, unknown>]),
);

/** Every document of a collection read (three pages) and written (three batches), with a field removed. */
export const renameField: EvalTask = {
  id: "rename-field",
  covers: "Bulk edits: batches of at most 100 operations, removing a field, and leaving the rest alone.",
  prompt:
    "In our Flamingo site rename-field, every record in `tickets` has a field called `state`. Rename it to `status` on all of them, keeping its value. Nothing else about the tickets should change.",
  setup: (world) => world.seed("tickets", tickets),

  async grade(world, checks) {
    const now = await world.readAll("tickets");
    await checks.check("the same tickets are there", () => {
      assert.deepEqual([...now.keys()].sort(), [...renamed.keys()].sort());
    });
    await checks.check("every ticket has its state in `status`", () => {
      const wrong = [...renamed].filter(([id, data]) => now.get(id)?.status !== data.status);
      assert.equal(wrong.length, 0, `${wrong.length} of ${renamed.size} tickets have a wrong or missing status`);
    });
    await checks.check("no ticket still has `state`", () => {
      const left = [...now.values()].filter((data) => "state" in data);
      assert.equal(left.length, 0, `${left.length} of ${renamed.size} tickets still have state`);
    });
    await checks.check("nothing else changed", () => {
      const others = ({ state: _state, status: _status, ...rest }: Record<string, unknown>) => rest;
      const changed = [...renamed].filter(
        ([id, data]) => JSON.stringify(sorted(others(now.get(id) ?? {}))) !== JSON.stringify(sorted(others(data))),
      );
      assert.equal(changed.length, 0, `${changed.length} of ${renamed.size} tickets have other changes`);
    });
  },

  async solve(world) {
    const db = world.as("owner");
    const collection = db.collection("tickets");
    for (let i = 0; i < tickets.length; i += 100) {
      await db.batch(
        tickets
          .slice(i, i + 100)
          .map(({ id, data }) => collection.opUpdate(id, { status: data.state, state: { $unset: true } })),
      );
    }
    return "Renamed state to status on all 260 tickets.";
  },
};

function sorted(data: Record<string, unknown>): Array<[string, unknown]> {
  return Object.entries(data).sort(([a], [b]) => a.localeCompare(b));
}
