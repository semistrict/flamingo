import { afterAll, describe, expect, it } from "vitest";
import { closeBrowser } from "./browser.ts";
import { Checklist } from "./checks.ts";
import type { EvalTask } from "./task.ts";
import { TASKS } from "./tasks/index.ts";
import { World } from "./world.ts";

/**
 * No model runs here. An eval is only worth its grader, so each one is tried on both answers it
 * has to tell apart: the job done by hand, and nothing done at all.
 */

async function grade(task: EvalTask, work: (world: World) => Promise<string>): Promise<Checklist> {
  const world = await World.for(task);
  try {
    const answer = await work(world);
    const checks = new Checklist();
    await task.grade(world, checks, answer);
    return checks;
  } finally {
    await world.close();
  }
}

afterAll(closeBrowser);

// Seeding thousands of documents, cloning, and two browsers waiting out what never appears.
describe.each(TASKS.map((task) => [task.id, task] as const))("%s", (_id, task) => {
  it("passes once the job is done", { timeout: 60_000 }, async () => {
    const checks = await grade(task, (world) => task.solve(world));
    expect(checks.results.filter(({ ok }) => !ok)).toEqual([]);
    expect(checks.passed).toBe(true);
  });

  it("fails when nothing was done", { timeout: 60_000 }, async () => {
    const checks = await grade(task, async () => "Done!");
    expect(checks.passed).toBe(false);
  });
});
