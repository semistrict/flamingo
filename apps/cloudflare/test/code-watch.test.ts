import { describe, expect, it, vi } from "vitest";
import type { AuthContext, LiveQueryServerFrame } from "@flamingo/protocol";
import { DatabaseWatch, watchDatabase } from "../src/code/watch.ts";
import { BINDING_SOCKET_HEADER, PRE_AUTH_HEADER } from "../src/realtime-headers.ts";
import { setup } from "./code-setup.ts";
import { pageEnv } from "./env-client.ts";
import { deployTestConfigDo } from "./git-site-helper.ts";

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
  await deployTestConfigDo(t.dbStub, t.owner, {
    rules: `
match /flamingo:bindings/TALLY {
  allow invoke: if request.auth != null;
}
// Nobody reads votes directly: only their total, through TALLY.
match /votes/{vote} {
  allow read, write: if false;
}
`,
    bindings: {
      TALLY: { description: "Vote totals, pushed.", source: TALLY },
    },
  });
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

  it("lets the objects a binding returns keep callbacks too, however they are reached", async () => {
    const t = await setup("watch-objects");
    await deployTestConfigDo(t.dbStub, t.owner, {
      bindings: {
        ROOMS: {
          description: "Rooms that tell whoever listens.",
          source: `import { RpcTarget } from "cloudflare:workers";
          class Listeners extends RpcTarget {
            #calls = [];
            add(call) { this.#calls.push(call); return () => { this.#calls = this.#calls.filter((other) => other !== call); }; }
            async tell(text) { await Promise.all(this.#calls.map((call) => call(text))); return this.#calls.length; }
          }
          class Room extends RpcTarget {
            #listeners = new Listeners();
            get listeners() { return this.#listeners; }
            async nested() { return { listeners: [this.#listeners] }; }
          }
          export default class Rooms {
            #room = new Room();
            room() { return this.#room; }
          }`,
        },
      },
    });
    const page = await pageEnv<{ ROOMS: any }>(t.owner, t.databaseId);
    const heard: string[] = [];
    const room = await page.ROOMS.room();
    const stop = await room.listeners.add((text: string) => void heard.push(`a: ${text}`));
    const { listeners } = await room.nested();
    await listeners[0].add((text: string) => void heard.push(`b: ${text}`));
    expect(await room.listeners.tell("hi")).toBe(2);
    await stop();
    expect(await room.listeners.tell("bye")).toBe(1);
    expect(heard.sort()).toEqual(["a: hi", "b: bye", "b: hi"]);
    page.close();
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

describe("Wave 34C (M4) — watch.close() during reconnect does not leak sockets or hang", () => {
  const dummyAuth: AuthContext = {
    orgId: "org_m4",
    principalType: "user",
    uid: "usr_m4",
    issuer: null,
    member: { id: "mem_org_m4:usr_m4", roles: ["member"], siteGrants: ["*"] },
    siteRoles: [],
    agent: null,
    session: null,
    claims: {},
    scopes: ["data:read"],
    bindingId: "TALLY",
  };

  function makeSocketPair() {
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    server.accept();
    const received: unknown[] = [];
    let closed = false;
    server.addEventListener("message", (event) => {
      received.push(JSON.parse(String(event.data)));
    });
    server.addEventListener("close", () => {
      closed = true;
    });
    return {
      client,
      server,
      received,
      get closed() {
        return closed;
      },
      response: () => new Response(null, { status: 101, webSocket: client }),
    };
  }

  const dummyQuery = { collection: "votes", collectionGroup: false, recursive: false, limit: 50 };

  it("closes the newly opened socket without subscribing when watch.close() runs while reconnect fetch is in flight", async () => {
    const first = makeSocketPair();
    first.server.addEventListener("message", () => {
      first.server.send(JSON.stringify({ op: "subscribed", subId: "watch" }));
    });

    const second = makeSocketPair();
    const secondFetch = Promise.withResolvers<Response>();
    let fetchCount = 0;
    const host = {
      fetch: async () => {
        fetchCount++;
        if (fetchCount === 1) return first.response();
        return secondFetch.promise;
      },
    };

    const watch = await watchDatabase(host, "https://flamingo.test", dummyAuth, dummyQuery, () => {});
    expect(fetchCount).toBe(1);

    // Drop the initial socket to trigger reconnect, then wait until the reconnect fetch is in flight.
    first.server.close(1011, "restarting");
    await vi.waitFor(() => expect(fetchCount).toBe(2), { timeout: 2_000 });

    // Close the watch while the reconnect host.fetch is still pending.
    watch.close();

    // Now let the pending fetch resolve with the second WebSocketPair.
    secondFetch.resolve(second.response());

    // The second socket must be closed promptly and must NEVER receive a subscribe frame.
    await vi.waitFor(() => expect(second.closed).toBe(true), { timeout: 1_000 });
    expect(second.received).toEqual([]);
  });

  it("settles pending reconnect immediately when watch.close() runs after fetch resolves but before subscribed arrives", async () => {
    const first = makeSocketPair();
    first.server.addEventListener("message", () => {
      first.server.send(JSON.stringify({ op: "subscribed", subId: "watch" }));
    });

    // Second socket intentionally never sends `subscribed`.
    const second = makeSocketPair();
    let fetchCount = 0;
    const host = {
      fetch: async () => {
        fetchCount++;
        if (fetchCount === 1) return first.response();
        return second.response();
      },
    };

    const watch = new DatabaseWatch(host, "https://flamingo.test", dummyAuth, dummyQuery, () => {});
    await watch.connect();
    expect(fetchCount).toBe(1);

    // Drop the initial socket to trigger reconnect; wait until socket 2 has sent `subscribe` and is waiting for `subscribed`.
    first.server.close(1011, "restarting");
    await vi.waitFor(() => expect(second.received).toHaveLength(1), { timeout: 2_000 });

    // Close BEFORE server ever sends `subscribed`.
    watch.close();

    // Reconnect loop must settle promptly (not hang forever waiting on `subscribed`) and socket 2 must close.
    const outcome = await Promise.race([
      watch.reconnectTask.then(() => "settled"),
      new Promise<string>((resolve) => setTimeout(() => resolve("HUNG"), 500)),
    ]);
    expect(outcome).toBe("settled");
    await vi.waitFor(() => expect(second.closed).toBe(true), { timeout: 1_000 });
  });
});
