import { describe, expect, it } from "vitest";
import { MAX_TRANSACTION_OPS } from "@flamingo/protocol";
import { setup } from "./code-setup.ts";
import { pageEnv } from "./env-client.ts";
import { deployTestConfigDo } from "./git-site-helper.ts";

/** Moves points between accounts; `between` runs in the middle of an attempt, once per call. */
const BANK = `export default class Bank {
  async move(from, to, n, between) {
    let attempts = 0;
    const left = await this.env.DB.transaction(async (tx) => {
      attempts += 1;
      const [a, b] = await Promise.all([tx.get("accounts/" + from), tx.get("accounts/" + to)]);
      if (attempts === 1) await between?.();
      if (a.data.points < n) throw new Error("too few points");
      tx.update(a.path, { points: a.data.points - n });
      if (b) tx.update(b.path, { points: b.data.points + n });
      else tx.create("accounts", { points: n }, { id: to });
      return a.data.points - n;
    });
    return { left, attempts };
  }
  /** Adds the total of what a query finds, which it only reads. */
  async total(id, between) {
    let attempts = 0;
    await this.env.DB.transaction(async (tx) => {
      attempts += 1;
      const { records } = await tx.query({ collection: "accounts" });
      if (attempts === 1) await between?.();
      tx.batch([{ op: "create", collection: "totals", id, data: { points: records.reduce((sum, { data }) => sum + data.points, 0) } }]);
    });
    return attempts;
  }
  async contend(id, times) {
    for (let i = 0; i < times; i++) {
      await this.env.DB.transaction(async (tx) => {
        const record = await tx.get("accounts/" + id);
        tx.update(record.path, { points: record.data.points + 1 });
      });
    }
  }
  async many(n) {
    await this.env.DB.transaction((tx) => {
      for (let i = 0; i < n; i++) tx.create("many", { i }, { id: "d" + i });
    });
  }
  async always(between) {
    let attempts = 0;
    await this.env.DB.transaction(async (tx) => {
      attempts += 1;
      const { path } = await tx.get("accounts/a");
      await between();
      tx.update(path, { attempts });
    }).catch((err) => { throw new Error(err.code + " after " + attempts); });
  }
  async misuse(how) {
    let kept;
    await this.env.DB.transaction(async (tx) => {
      kept = tx;
      if (how === "get") { tx.update("accounts/a", { points: 0 }); await tx.get("accounts/a"); }
      if (how === "query") { tx.create("other", {}); await tx.query({ collection: "accounts" }); }
    });
    kept.update("accounts/a", { points: 0 });
  }
}`;

async function bank(label: string) {
  const t = await setup(label);
  await deployTestConfigDo(t.dbStub, t.owner, { bindings: { BANK: { description: "Points.", source: BANK } } });
  await t.dbStub.createRecord(t.owner, "accounts", { points: 10 }, { id: "a" });
  await t.dbStub.createRecord(t.owner, "accounts", { points: 1 }, { id: "b" });
  const page = await pageEnv<{ BANK: any }>(t.owner, t.databaseId);
  const points = async (id: string) => (await t.readDoc(`accounts/${id}`))?.data.points;
  return { ...t, page, points };
}

describe("transactions: a binding's reads and writes as one step", () => {
  it("commits what was decided on what still holds, and starts over on what does not", async () => {
    const t = await bank("tx");
    expect(await t.page.BANK.move("a", "b", 4)).toEqual({ left: 6, attempts: 1 });
    expect([await t.points("a"), await t.points("b")]).toEqual([6, 5]);

    // A document it wrote on changed meanwhile.
    const changed = await t.page.BANK.move("a", "b", 1, async () => void (await t.dbStub.updateRecord(t.owner, "accounts/a", { points: 100 })));
    expect(changed).toEqual({ left: 99, attempts: 2 });
    // One that was not there is now.
    const appeared = await t.page.BANK.move("a", "c", 9, async () => void (await t.dbStub.createRecord(t.owner, "accounts", { points: 1 }, { id: "c" })));
    expect(appeared).toEqual({ left: 90, attempts: 2 });
    expect(await t.points("c")).toBe(10);
    // One went away, and came back at the version it had.
    const replaced = await t.page.BANK.move("a", "c", 1, async () => {
      await t.dbStub.deleteRecord(t.owner, "accounts/c");
      await t.dbStub.createRecord(t.owner, "accounts", { points: 50 }, { id: "c" });
    });
    expect(replaced.attempts).toBe(2);
    expect(await t.points("c")).toBe(51);
    t.page.close();
  });

  it("notices changes to what it only read, by queries too", async () => {
    const t = await bank("tx-read");
    const attempts = await t.page.BANK.total("now", async () => void (await t.dbStub.updateRecord(t.owner, "accounts/b", { points: 5 })));
    expect(attempts).toBe(2);
    expect(await t.readDoc("totals/now")).toMatchObject({ version: 1, data: { points: 15 } });
    t.page.close();
  });

  it("loses no update when many write the same document at once", async () => {
    const t = await bank("tx-contend");
    const other = await pageEnv<{ BANK: any }>(t.owner, t.databaseId);
    await Promise.all([t.page.BANK.contend("a", 5), t.page.BANK.contend("a", 5), other.BANK.contend("a", 5)]);
    expect(await t.points("a")).toBe(25);
    other.close();
    t.page.close();
  });

  it("writes nothing when the function throws, or when it never gets to commit", async () => {
    const t = await bank("tx-none");
    await expect(t.page.BANK.move("a", "b", 11)).rejects.toThrow("too few points");
    let n = 0;
    await expect(t.page.BANK.always(async () => void (await t.dbStub.updateRecord(t.owner, "accounts/a", { n: ++n })))).rejects.toThrow("VERSION_CONFLICT after 8");
    expect((await t.readDoc("accounts/a"))?.data).toEqual({ points: 10, n: 8 });
    t.page.close();
  });

  it(`takes up to ${MAX_TRANSACTION_OPS} writes`, async () => {
    const t = await bank("tx-many");
    await expect(t.page.BANK.many(MAX_TRANSACTION_OPS + 1)).rejects.toThrow();
    expect(await t.readDoc("many/d0")).toBeNull();
    await t.page.BANK.many(MAX_TRANSACTION_OPS);
    expect(await t.readDoc(`many/d${MAX_TRANSACTION_OPS - 1}`)).not.toBeNull();
    t.page.close();
  });

  it("says so when code reads what it wrote, or goes on after the end", async () => {
    const t = await bank("tx-misuse");
    await expect(t.page.BANK.misuse("get")).rejects.toThrow("read a document before writing it");
    await expect(t.page.BANK.misuse("query")).rejects.toThrow("query before writing");
    await expect(t.page.BANK.misuse("late")).rejects.toThrow("already ended");
    expect(await t.points("a")).toBe(10);
    t.page.close();
  });

  it("is a binding's alone: what it says of documents would tell others about ones they may not see", async () => {
    const t = await bank("tx-only");
    const commit = { operations: [{ op: "create" as const, collection: "x", data: {} }], reads: [] };
    await expect(Promise.resolve(t.dbStub.commitTransaction(t.owner, commit))).rejects.toThrow("Only stored bindings have transactions");
    t.page.close();
  });
});
