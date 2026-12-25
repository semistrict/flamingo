import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { QueryRequestSchema, type RecordEnvelope, type TriggerSpec, type TriggerStatus } from "@flamingo/protocol";
import { failure, setup } from "./code-setup.ts";
import { drainAlarms, holdAlarms, restartFromStorage, runAlarm, type DbStub } from "./encryption-helpers.ts";
import { deployTestConfigDo } from "./git-site-helper.ts";

/** Notes down each event it is called with in `seen`, and does what the document asks for. */
const SOURCE = `export default class Hooks {
  async onTask(event: FlamingoTriggerEvent): Promise<void> {
    const { type, path, params, seq, attempt, record } = event;
    await this.env.DB.create("seen", { seq, type, path, id: params.task, attempt, n: record?.data.n ?? null, by: this.env.CALLER.principalType });
    if (record?.data.fail) throw new Error("no luck");
    if (record?.data.copy) await this.env.DB.create("tasks", { n: "copy" });
    if (record?.data.touch) await this.env.DB.update(path, { touch: null, n: "touched" });
  }

  async onDue(event: FlamingoTriggerEvent): Promise<void> {
    const { type, path, seq, record } = event;
    await this.env.DB.create("seen", { seq, type, path, n: record!.data.n ?? null });
    if (record!.data.again) await this.env.DB.update(path, { again: null, due: record!.data.again });
  }

  async plain(): Promise<void> {}
}`;

const WRITES: TriggerSpec = { name: "writes", match: "tasks/{task}", on: ["create", "update", "delete"], bindingName: "HOOKS", method: "onTask" };
const DUE: TriggerSpec = { name: "due", match: "tasks/{task}", at: "due", bindingName: "HOOKS", method: "onDue" };

const PAST = "2020-01-01T00:00:00.000Z";
const FUTURE = "2999-01-01T00:00:00.000Z";

async function site(triggers: TriggerSpec[]) {
  const t = await setup("triggers", { owner: "Ana", member: "Ben" });
  await holdAlarms(t.dbStub);
  const deploy = (next: TriggerSpec[]) =>
    deployTestConfigDo(t.dbStub, t.owner, { bindings: { HOOKS: { description: "Trigger handlers.", source: SOURCE } }, triggers: next });
  await deploy(triggers);
  /** What the handlers noted down since the last look, in order. */
  const seen = async (): Promise<Array<Record<string, unknown>>> => {
    const query = QueryRequestSchema.parse({ collection: "seen", orderBy: [{ field: "seq", dir: "asc" }] });
    const { records } = (await t.dbStub.queryRecords(t.owner, query)) as unknown as { records: RecordEnvelope[] };
    for (const { path } of records) await t.dbStub.deleteRecord(t.owner, path);
    return records.map(({ data: { seq: _, ...rest } }) => rest);
  };
  const status = async () => (await t.dbStub.listTriggers(t.owner)) as TriggerStatus[];
  return { ...t, deploy, seen, status };
}

/** Move the calls owed, and the task that makes them, `ms` closer. */
const passTime = (dbStub: DbStub, ms: number) =>
  runInDurableObject(dbStub, (_instance, state) => {
    state.storage.sql.exec("UPDATE _trigger_events SET run_at = run_at - ?", ms);
    state.storage.sql.exec("UPDATE _scheduled_tasks SET run_at = 0 WHERE kind = 'triggers'");
  });

describe("triggers on writes", () => {
  it("calls the binding once for what came of a document's writes, as Flamingo", async () => {
    const t = await site([WRITES]);
    await t.dbStub.createRecord(t.owner, "tasks", { n: 1 }, { id: "a" });
    await t.dbStub.updateRecord(t.owner, "tasks/a", { n: 2 });
    await t.dbStub.createRecord(t.owner, "tasks", { n: 1 }, { id: "gone" });
    await t.dbStub.deleteRecord(t.owner, "tasks/gone");
    await t.dbStub.createRecord(t.owner, "notes", { n: 1 }, { id: "other" });
    expect((await t.status())[0]).toMatchObject({ ...WRITES, pending: 2, lastStatus: null });

    await drainAlarms(t.dbStub);
    expect(await t.seen()).toEqual([{ type: "create", path: "tasks/a", id: "a", attempt: 1, n: 2, by: "service" }]);
    expect((await t.status())[0]).toMatchObject({ pending: 0, nextRunAt: null, lastStatus: "ok", lastError: null });

    await t.dbStub.updateRecord(t.owner, "tasks/a", { n: 3 });
    await drainAlarms(t.dbStub);
    await t.dbStub.deleteRecord(t.owner, "tasks/a");
    await drainAlarms(t.dbStub);
    expect((await t.seen()).map(({ type, n }) => [type, n])).toEqual([["update", 3], ["delete", null]]);
  });

  it("does not set itself off", async () => {
    const t = await site([WRITES]);
    await t.dbStub.createRecord(t.owner, "tasks", { n: 1, copy: true, touch: true }, { id: "a" });
    await drainAlarms(t.dbStub);
    expect((await t.seen()).map(({ path }) => path)).toEqual(["tasks/a"]);
    expect(await t.dbStub.getRecord(t.owner, "tasks/a")).toMatchObject({ data: { n: "touched" } });
  });

  it("tries a failed call again with a growing wait, alone, and gives up in the end", async () => {
    const t = await site([WRITES]);
    await t.dbStub.createRecord(t.owner, "tasks", { fail: true }, { id: "bad" });
    await t.dbStub.createRecord(t.owner, "tasks", { n: 1 }, { id: "good" });
    await drainAlarms(t.dbStub);
    expect((await t.seen()).map(({ path }) => path)).toEqual(["tasks/bad", "tasks/good"]);
    const [failing] = await t.status();
    expect(failing).toMatchObject({ pending: 1, lastStatus: "error", lastError: "no luck" });
    expect(Date.parse(failing!.nextRunAt!)).toBeGreaterThan(Date.now() + 5_000);

    // A write meanwhile neither hurries it nor is lost.
    await t.dbStub.updateRecord(t.owner, "tasks/bad", { n: 2 });
    await drainAlarms(t.dbStub);
    expect(await t.seen()).toEqual([]);
    for (let attempt = 2; attempt <= 8; attempt++) {
      await passTime(t.dbStub, 60 * 60_000);
      await runAlarm(t.dbStub);
      expect(await t.seen()).toMatchObject([{ type: "create", path: "tasks/bad", attempt, n: 2 }]);
    }
    expect((await t.status())[0]).toMatchObject({ pending: 0, lastStatus: "error" });
  });

  it("keeps what it owes through a restart, a new method, and drops it with the trigger", async () => {
    const t = await site([WRITES]);
    await t.dbStub.createRecord(t.owner, "tasks", { n: 1 }, { id: "a" });
    await restartFromStorage(t.dbStub, () => {});
    await t.deploy([{ ...WRITES, method: "plain" }]);
    expect((await t.status())[0]).toMatchObject({ method: "plain", pending: 1 });
    await t.deploy([]);
    expect(await t.status()).toEqual([]);
    await t.deploy([WRITES]);
    expect((await t.status())[0]).toMatchObject({ pending: 0 });
  });

  it("refuses triggers that could not work, and lists them for owners only", async () => {
    const t = await site([]);
    const refused = async (trigger: TriggerSpec) => (await failure(t.deploy([trigger]))).message;
    expect(await refused({ ...WRITES, bindingName: "NOPE" })).toContain("unknown binding 'NOPE'");
    expect(await refused({ ...WRITES, method: "missing" })).toContain("unknown or disallowed method 'missing'");
    expect(await refused({ ...WRITES, match: "tasks" })).toContain("does not match documents");
    expect(await failure(t.dbStub.listTriggers(t.member))).toMatchObject({ code: "FORBIDDEN_SCOPE" });
  });
});

describe("triggers at a time", () => {
  it("calls the binding when a document's time comes, wherever it moves", async () => {
    const t = await site([DUE]);
    await t.dbStub.createRecord(t.owner, "tasks", { n: 1, due: FUTURE }, { id: "a" });
    await t.dbStub.createRecord(t.owner, "tasks", { n: 1, due: PAST }, { id: "canceled" });
    await t.dbStub.updateRecord(t.owner, "tasks/canceled", { due: null });
    await drainAlarms(t.dbStub);
    expect(await t.seen()).toEqual([]);
    expect((await t.status())[0]).toMatchObject({ pending: 1, nextRunAt: FUTURE });

    await t.dbStub.updateRecord(t.owner, "tasks/a", { due: PAST });
    await drainAlarms(t.dbStub);
    expect(await t.seen()).toEqual([{ type: "due", path: "tasks/a", n: 1 }]);

    // Once per time: other writes to the document do not repeat it.
    await t.dbStub.updateRecord(t.owner, "tasks/a", { n: 2 });
    await drainAlarms(t.dbStub);
    expect(await t.seen()).toEqual([]);
  });

  it("lets a call set the next time", async () => {
    const t = await site([DUE]);
    await t.dbStub.createRecord(t.owner, "tasks", { due: PAST, again: FUTURE }, { id: "a" });
    await drainAlarms(t.dbStub);
    expect(await t.seen()).toHaveLength(1);
    expect((await t.status())[0]).toMatchObject({ pending: 1, nextRunAt: FUTURE, lastStatus: "ok" });
  });

  it("minds the times documents already hold when it is installed", async () => {
    const t = await site([]);
    for (const [id, due] of [["a", PAST], ["b", FUTURE], ["c", null]] as const) {
      await t.dbStub.createRecord(t.owner, "tasks", { due }, { id });
    }
    await t.deploy([DUE]);
    await drainAlarms(t.dbStub);
    expect((await t.seen()).map(({ path }) => path)).toEqual(["tasks/a"]);
    expect((await t.status())[0]).toMatchObject({ pending: 1, nextRunAt: FUTURE });
  });
});
