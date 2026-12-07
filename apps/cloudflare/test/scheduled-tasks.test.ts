import { runInDurableObject } from "cloudflare:test";
import { env } from "./env.ts";
import { doNames } from "@flamingo/protocol";
import { describe, expect, it } from "vitest";
import { TASK_RETRY_BASE_MS, taskRetryDelay, type ScheduledTasks } from "../src/dos/scheduled-tasks.ts";
import { KEY_REVALIDATE_MS } from "../src/dos/database-keyring.ts";
import { fakeAws } from "./fake-aws.ts";
import {
  advanceKeyringClock,
  dueTasks,
  encryptingOrg,
  holdAlarms,
  recordOrgCalls,
  runAlarm,
  runScheduledTasksNow,
  setupOrg,
  useFakeAws,
  type DbStub,
} from "./encryption-helpers.ts";

/**
 * A database's scheduled tasks (usage flushes, garbage collection, index rebuilds, re-encryption)
 * run from its alarm: none is lost by failing, and one failing task never holds the others back.
 */

type TaskRow = {
  kind: string;
  run_at: number;
  attempts: number;
  last_error: string | null;
};

function taskRows(dbStub: DbStub) {
  return runInDurableObject(dbStub, (_i, state) =>
    state.storage.sql.exec<TaskRow>("SELECT kind, run_at, attempts, last_error FROM _scheduled_tasks ORDER BY kind").toArray(),
  );
}

/** Make the next `times` calls of `method` on the database object throw. */
function failNext(dbStub: DbStub, method: string, times: number) {
  return runInDurableObject(dbStub, (instance) => {
    const target = instance as unknown as Record<string, (...args: unknown[]) => unknown>;
    const real = Object.getPrototypeOf(target)[method] as (...args: unknown[]) => unknown;
    let left = times;
    target[method] = function (this: unknown, ...args: unknown[]) {
      if (left > 0) {
        left--;
        throw new Error(`${method} is unavailable`);
      }
      return real.apply(this, args);
    };
  });
}

/** Schedule tasks directly, due `at` (as the database does when it has work for them). */
function schedule(dbStub: DbStub, kinds: string[], at = 0) {
  return runInDurableObject(dbStub, (instance) => {
    const tasks = (instance as unknown as { tasks: ScheduledTasks }).tasks;
    for (const kind of kinds) tasks.scheduleSync(kind, at);
  });
}

useFakeAws();

describe("scheduled tasks", () => {
  it("keeps a failed task scheduled with backoff, runs the other due tasks, and retries it until it succeeds", async () => {
    const org = await setupOrg("tasks-failure");
    const { dbStub } = await org.createDatabase("tasks");
    await holdAlarms(dbStub);
    // Work for two tasks: usage to send to the organization, an expired idempotency entry to delete.
    await dbStub.createRecord(org.owner, "notes", { text: "a" }, { id: "a", idempotencyKey: "k1" });
    await runInDurableObject(dbStub, (_i, state) => state.storage.sql.exec("UPDATE _idempotency SET expires_at = 1"));
    const outbox = () =>
      runInDurableObject(dbStub, (_i, state) => state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM _usage_outbox").one().n);
    expect(await outbox()).toBeGreaterThan(0);

    // The usage flush fails twice (the organization is unreachable), and sorts first.
    await failNext(dbStub, "flushUsageOutbox", 2);
    await schedule(dbStub, ["usage_flush", "idempotency_gc"]);
    const before = Date.now();
    await runAlarm(dbStub);

    // The flush is still scheduled, for a retry after the first backoff; the other task ran.
    const idempotency = await runInDurableObject(dbStub, (_i, state) => state.storage.sql.exec("SELECT 1 FROM _idempotency").toArray().length);
    expect(idempotency).toBe(0);
    const [flush] = await taskRows(dbStub);
    expect(flush).toMatchObject({ kind: "usage_flush", attempts: 1, last_error: "flushUsageOutbox is unavailable" });
    expect(flush!.run_at).toBeGreaterThanOrEqual(before + TASK_RETRY_BASE_MS);
    expect(await dueTasks(dbStub)).toEqual([]);

    // The second failure doubles the wait; the third attempt succeeds and removes the task.
    await runInDurableObject(dbStub, (_i, state) => state.storage.sql.exec("UPDATE _scheduled_tasks SET run_at = 0"));
    const second = Date.now();
    await runAlarm(dbStub);
    const [again] = await taskRows(dbStub);
    expect(again).toMatchObject({ kind: "usage_flush", attempts: 2 });
    expect(again!.run_at).toBeGreaterThanOrEqual(second + taskRetryDelay(2));
    expect(taskRetryDelay(2)).toBe(2 * TASK_RETRY_BASE_MS);

    await runScheduledTasksNow(dbStub);
    expect(await outbox()).toBe(0);
    expect((await taskRows(dbStub)).map((t) => t.kind)).not.toContain("usage_flush");
  });

  it("keeps a task that was scheduled again while it ran", async () => {
    const org = await setupOrg("tasks-rescheduled");
    const { dbStub } = await org.createDatabase("tasks");
    await holdAlarms(dbStub);
    // While the garbage collection runs, a write asks for another collection a day from now.
    const later = Date.now() + 24 * 60 * 60_000;
    await runInDurableObject(dbStub, (instance) => {
      const target = instance as unknown as { tasks: ScheduledTasks; runAssetGc(now: number): Promise<unknown> };
      const real = Object.getPrototypeOf(target).runAssetGc as (now: number) => Promise<unknown>;
      target.runAssetGc = async function (this: typeof target, now: number) {
        const result = await real.call(this, now);
        this.tasks.scheduleSync("asset_gc", later);
        return result;
      };
    });
    await schedule(dbStub, ["asset_gc"]);
    await runAlarm(dbStub);
    const rows = await taskRows(dbStub);
    // It runs exactly when it asked to (not at the retry time its run was claimed with).
    expect(rows).toEqual([{ kind: "asset_gc", run_at: later, attempts: 0, last_error: null }]);
  });

  it("runs a task that schedules its own next run at the time it asked for, run after run", async () => {
    const org = await setupOrg("tasks-self-rescheduling");
    const { dbStub } = await org.createDatabase("tasks");
    await holdAlarms(dbStub);
    // An idempotent write: its entry expires in a day, so the collection asks to run again then.
    await dbStub.createRecord(org.owner, "notes", { text: "a" }, { id: "a", idempotencyKey: "k1" });
    const expiresAt = await runInDurableObject(dbStub, (_i, state) =>
      state.storage.sql.exec<{ at: number }>("SELECT expires_at AS at FROM _idempotency").one().at,
    );
    await schedule(dbStub, ["idempotency_gc"]);
    for (let run = 0; run < 3; run++) {
      await runAlarm(dbStub);
      const rows = await taskRows(dbStub);
      expect(rows.filter((t) => t.kind === "idempotency_gc")).toEqual([
        { kind: "idempotency_gc", run_at: expiresAt, attempts: 0, last_error: null },
      ]);
      // Nothing is due before then: the alarm sleeps until the entry expires.
      expect(await dueTasks(dbStub)).not.toContain("idempotency_gc");
      // Something asks for a collection now (running earlier than asked is harmless): it runs again.
      await schedule(dbStub, ["idempotency_gc"]);
    }
  });

  it("runs the tasks that need no key while the data key cannot be loaded, and backs off the others", async () => {
    const org = await encryptingOrg("tasks-key-refused");
    const { dbStub } = await org.createDatabase("tasks");
    // Work for keyless tasks (usage to send, an expired idempotency entry), and an index rebuild, which needs the key.
    await dbStub.createRecord(org.owner, "notes", { text: "a" }, { id: "a", idempotencyKey: "k1" });
    await runInDurableObject(dbStub, (_i, state) => state.storage.sql.exec("UPDATE _idempotency SET expires_at = 1"));
    const counts = () =>
      runInDurableObject(dbStub, (_i, state) => ({
        outbox: state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM _usage_outbox").one().n,
        idempotency: state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM _idempotency").one().n,
      }));
    expect(await counts()).toEqual({ outbox: expect.any(Number), idempotency: 1 });
    await schedule(dbStub, ["usage_flush", "idempotency_gc", "reindex"]);

    // The customer revokes the key, and the database's copy of the data key expires.
    fakeAws.setKeyState(org.keyArn, "access-revoked");
    await advanceKeyringClock(dbStub, KEY_REVALIDATE_MS + 1);
    const orgCalls = await recordOrgCalls(dbStub);
    const before = Date.now();
    await runAlarm(dbStub);

    // The keyless tasks ran; the rebuild is pushed back with the scheduler's backoff, with the key's error.
    expect(await counts()).toEqual({ outbox: 0, idempotency: 0 });
    const rows = await taskRows(dbStub);
    expect(rows).toEqual([expect.objectContaining({ kind: "reindex", attempts: 1, last_error: expect.stringContaining("ENCRYPTION_KEY_ACCESS_DENIED") })]);
    expect(rows[0]!.run_at).toBeGreaterThanOrEqual(before + TASK_RETRY_BASE_MS);
    // The usage went to the organization; with nothing to re-encrypt, there is no progress to report.
    expect(orgCalls.some((c) => c.startsWith("ingestUsageBatch("))).toBe(true);
    expect(orgCalls.filter((c) => c.startsWith("reportDataEncryption("))).toEqual([]);

    // Each further attempt backs off further; once the key is back, the task runs and is done.
    await runInDurableObject(dbStub, (_i, state) => state.storage.sql.exec("UPDATE _scheduled_tasks SET run_at = 0"));
    await runAlarm(dbStub);
    expect(await taskRows(dbStub)).toEqual([expect.objectContaining({ kind: "reindex", attempts: 2 })]);
    fakeAws.setKeyState(org.keyArn, "enabled");
    await runScheduledTasksNow(dbStub);
    expect(await taskRows(dbStub)).toEqual([]);
  });

  it("leaves a deleted database no task to run and no alarm to wake it", async () => {
    const org = await setupOrg("tasks-deleted");
    // Not through `org.createDatabase`: this database arms its alarm as in production.
    const { id: databaseId } = await org.orgStub.createDatabase({ name: "tasks", ownerId: org.ownerId });
    const dbStub: DbStub = env.DATABASE_DO.getByName(doNames.database(org.orgId, databaseId));
    const alarm = () => runInDurableObject(dbStub, (_i, state) => state.storage.getAlarm());
    // Usage to send to the organization later: a scheduled task, and the alarm that runs it.
    await dbStub.createRecord(org.owner, "notes", { text: "a" }, { id: "a" });
    expect((await taskRows(dbStub)).map((t) => t.kind)).toContain("usage_flush");
    expect(await alarm()).toEqual(expect.any(Number));

    await org.orgStub.deleteDatabase({ databaseId, confirmDatabaseId: databaseId });
    expect(await taskRows(dbStub)).toEqual([]);
    expect(await alarm()).toBeNull();

    // A database deleted by a version that left its tasks behind: its alarm drops them instead of failing each forever.
    await schedule(dbStub, ["usage_flush", "asset_gc"], Date.now() + 60_000);
    expect(await alarm()).toEqual(expect.any(Number));
    await runInDurableObject(dbStub, (instance) => (instance as unknown as { alarm(): Promise<void> }).alarm());
    expect(await taskRows(dbStub)).toEqual([]);
    expect(await alarm()).toBeNull();
  });
});
