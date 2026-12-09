import { describe, expect, it, vi } from "vitest";
import type { AuthContext, LiveQueryServerFrame } from "@flamingo/protocol";
import { BINDING_SOCKET_HEADER, PRE_AUTH_HEADER } from "../src/realtime-headers.ts";
import { setup } from "./code-setup.ts";
import { pageEnv } from "./env-client.ts";

/**
 * Totals of a locked collection, pushed to whoever follows: the binding watches `votes` (no
 * Security Rules: it is trusted) and calls its caller's function with each new total.
 */
const TALLY = `export default class Tally {
  /** Call onTotal with the total now, and again after every change, until the caller goes away. */
  async follow(onTotal) {
    const votes = new Map();
    await this.env.DB.watch({ collection: "votes" }, async (event) => {
      if (event.type === "error") return;
      if (event.type === "snapshot") {
        votes.clear();
        for (const record of event.records) votes.set(record.path, record);
      } else if (event.type === "delete" || event.type === "leave") {
        votes.delete(event.record.path);
      } else {
        votes.set(event.record.path, event.record);
      }
      await onTotal([...votes.values()].reduce((sum, record) => sum + record.data.n, 0));
    });
    return "following";
  }
}`;

async function tallyDatabase(label: string) {
  const t = await setup(label);
  await t.dbStub.rulesApply(t.owner, {
    rules: `
match /flamingo:bindings/{binding} {
  allow invoke: if request.auth != null && binding == "TALLY";
}
// Nobody reads votes directly: only their total, through TALLY.
match /votes/{vote} {
  allow read, write: if false;
}
`,
  });
  await t.backend.bindingsInstall(t.owner, { databaseId: t.databaseId, name: "TALLY", binding: { description: "Vote totals, pushed.", source: TALLY } });
  return t;
}

/** A realtime socket opened on the database's object directly (as the Worker does), and the frames it gets. */
async function socketTo(t: Awaited<ReturnType<typeof setup>>, auth: AuthContext, headers: Record<string, string> = {}) {
  const response = await t.dbStub.fetch(
    new Request("https://flamingo.test/realtime", { headers: { Upgrade: "websocket", [PRE_AUTH_HEADER]: JSON.stringify(auth), ...headers } }),
  );
  const socket = response.webSocket!;
  socket.accept();
  const frames: LiveQueryServerFrame[] = [];
  socket.addEventListener("message", (event) => frames.push(JSON.parse(String(event.data)) as LiveQueryServerFrame));
  return { socket, frames };
}

describe("watch: bindings push changes to their callers instead of being polled", () => {
  it("delivers a binding's live query to a page's callback as the data changes, whoever changes it, until the page goes away", async () => {
    const t = await tallyDatabase("watch");
    await t.dbStub.createRecord(t.owner, "votes", { n: 1 }, { id: "a" });

    // The page passes a function; the binding keeps it and calls it with each new total.
    const page = await pageEnv<{ TALLY: any }>(t.member, t.databaseId);
    const totals: number[] = [];
    expect(await page.TALLY.follow((total: number) => totals.push(total))).toBe("following");
    await vi.waitFor(() => expect(totals).toEqual([1]));

    // Changes by anyone (here the owner, writing directly) reach the page, in order.
    await t.dbStub.createRecord(t.owner, "votes", { n: 2 }, { id: "b" });
    await vi.waitFor(() => expect(totals).toEqual([1, 3]));
    await t.dbStub.updateRecord(t.owner, "votes/a", { n: 10 });
    await vi.waitFor(() => expect(totals).toEqual([1, 3, 12]));
    await t.dbStub.deleteRecord(t.owner, "votes/b");
    await vi.waitFor(() => expect(totals).toEqual([1, 3, 12, 10]));

    // The page goes away: its binding stops, and its watch with it. Another page following the
    // same changes shows that the change was delivered (to it) while the first page heard nothing.
    page.close();
    const other = await pageEnv<{ TALLY: any }>(t.owner, t.databaseId);
    const otherTotals: number[] = [];
    await other.TALLY.follow((total: number) => otherTotals.push(total));
    await vi.waitFor(() => expect(otherTotals).toEqual([10]));
    await t.dbStub.createRecord(t.owner, "votes", { n: 5 }, { id: "c" });
    await vi.waitFor(() => expect(otherTotals).toEqual([10, 15]));
    expect(totals).toEqual([1, 3, 12, 10]);
    other.close();
  });

  it("trusts a socket as a binding's only when the code runner opens it as one", async () => {
    const t = await tallyDatabase("watch-trust");
    await t.dbStub.createRecord(t.owner, "votes", { n: 1 }, { id: "a" });
    const asBinding: AuthContext = { ...t.member, bindingId: "TALLY", scopes: ["data:read", "data:write"] };
    const subscribe = { op: "subscribe", subId: "s", collection: "votes", includeInitial: true };

    // A socket claiming a binding without the code runner's header is just the member: rules
    // apply, and the locked votes are refused. The code runner's socket for a binding's watch
    // reads what the binding may: everything.
    const claimed = await socketTo(t, asBinding);
    claimed.socket.send(JSON.stringify(subscribe));
    await vi.waitFor(() => expect(claimed.frames).toContainEqual(expect.objectContaining({ op: "error", code: "RULE_DENIED" })));
    claimed.socket.close();

    const watch = await socketTo(t, asBinding, { [BINDING_SOCKET_HEADER]: "1" });
    watch.socket.send(JSON.stringify(subscribe));
    await vi.waitFor(() =>
      expect(watch.frames).toContainEqual(expect.objectContaining({ op: "snapshot", records: [expect.objectContaining({ path: "votes/a" })] })),
    );
    watch.socket.close();
  });
});
