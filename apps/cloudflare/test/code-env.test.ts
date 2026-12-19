import { describe, expect, it, vi } from "vitest";
import type { LogsQueryResponse } from "@flamingo/protocol";
import { DatabaseCapability, SiteDatabaseCapability } from "../src/rpc-gateway.ts";
import { env } from "./env.ts";
import { failure, setup } from "./code-setup.ts";
import { clientOf } from "./env-client.ts";

const ORIGIN = "https://flamingo.test";

/** Polls as objects: ballots are locked away by rules, so voting goes through here, once per caller. */
const POLLS = `import { RpcTarget } from "cloudflare:workers";

class Poll extends RpcTarget {
  #env;
  #id;
  constructor(env, id) {
    super();
    this.#env = env;
    this.#id = id;
  }

  /** Vote once, as whoever calls: the totals after it. */
  async vote(choice) {
    const id = this.#id + "." + this.#env.CALLER.uid;
    if (await this.#env.DB.get("ballots/" + id)) throw new Error("already voted");
    await this.#env.DB.create("ballots", { poll: this.#id, choice }, { id });
    console.log("vote counted");
    return this.results();
  }

  async results() {
    const { records } = await this.#env.DB.query({ collection: "ballots" });
    const totals = {};
    for (const { data } of records) if (data.poll === this.#id) totals[data.choice] = (totals[data.choice] ?? 0) + 1;
    return totals;
  }
}

export default class Polls {
  #opened = 0;
  poll(id) {
    this.#opened++;
    return new Poll(this.env, id);
  }
  /** How many polls this instance has handed out. */
  opened() {
    return this.#opened;
  }
}`;

/** A database whose ballots only the POLLS binding reaches; members may use POLLS, not ADMIN. */
async function pollsDatabase(label: string) {
  const t = await setup(label);
  await t.dbStub.rulesApply(t.owner, {
    rules: `
match /flamingo:bindings/POLLS {
  allow invoke: if request.auth != null;
}
match /ballots/{ballot} {
  allow read, write: if false;
}
match /notes/{note} {
  allow read, write: if request.auth != null;
}
`,
  });
  await t.backend.bindingsInstall(t.owner, { databaseId: t.databaseId, name: "POLLS", binding: { description: "Polls, as objects.", source: POLLS } });
  await t.backend.bindingsInstall(t.owner, {
    databaseId: t.databaseId,
    name: "ADMIN",
    binding: { description: "Owners only.", source: "export default class { async wipe() { return 'wiped'; } }" },
  });
  return t;
}

/** What binding instances logged once they stopped (a connection's stop when it ends). */
async function bindingLogs(t: Awaited<ReturnType<typeof setup>>, binding: string): Promise<string[]> {
  const logs = (await t.backend.logsQuery(t.owner, { databaseId: t.databaseId, sources: ["code"] })) as LogsQueryResponse;
  return logs.entries.filter((e) => e.route === binding).map((e) => e.message);
}

describe("env for pages and clients: CALLER, DB as the caller, and stored bindings over Cap'n Web", () => {
  it("gives a page its viewer, its database under Security Rules, and the bindings allow invoke admits, live for its connection", async () => {
    const t = await pollsDatabase("page-env");
    const { client, db } = clientOf(new SiteDatabaseCapability(env, t.member, t.databaseId, ORIGIN));
    const page = await client.env<{ POLLS: any }>();

    expect(page.CALLER).toMatchObject({ uid: t.member.uid, name: "Member", principalType: "user" });
    // Only what `allow invoke` admits the viewer to; DB and CALLER are always there.
    expect(Object.keys(page)).toEqual(["CALLER", "DB", "POLLS"]);
    expect(await failure(db.binding("ADMIN"))).toMatchObject({ code: "NOT_FOUND" });

    // env.DB is the viewer's database: Security Rules apply (ballots are locked)…
    await expect(page.DB.create("notes", { text: "hi" }, { id: "n1" })).resolves.toMatchObject({ path: "notes/n1" });
    expect(await failure(page.DB.query({ collection: "ballots" }))).toMatchObject({ code: "RULE_DENIED" });
    expect(await failure(page.DB.create("ballots", { poll: "p1", choice: "stuffed" }))).toMatchObject({ code: "RULE_DENIED" });
    // …while the binding, trusted server code, reaches them and decides for itself: one vote each.
    // Calls on objects it returns are pipelined: poll() and vote() in one round trip.
    expect(await page.POLLS.poll("p1").vote("yes")).toEqual({ yes: 1 });
    // A binding's own refusal reaches the page as a Flamingo error (CODE_ERROR, its message unchanged)…
    expect(await failure(page.POLLS.poll("p1").vote("no"))).toMatchObject({ code: "CODE_ERROR", message: "already voted" });
    // …and a Flamingo error a binding lets through keeps its code (an invalid document ID here).
    expect(await failure(page.POLLS.poll("not an id").vote("no"))).toMatchObject({ code: "INVALID_QUERY" });
    expect(await page.POLLS.poll("p1").results()).toEqual({ yes: 1 });
    // One instance for the connection, shared by every call.
    expect(await page.POLLS.opened()).toBe(4);
    // The binding's console output goes to the database log once the instance stops, not before.
    expect(await bindingLogs(t, "POLLS")).toEqual([]);

    // The page goes away: its instance stops (and is logged).
    page.close();
    await vi.waitFor(async () => expect(await bindingLogs(t, "POLLS")).toEqual(["vote counted"]));

    // Another connection, another instance (the votes are the database's).
    const again = await clientOf(new SiteDatabaseCapability(env, t.owner, t.databaseId, ORIGIN)).client.env<{ POLLS: any }>();
    expect(await again.POLLS.opened()).toBe(0);
    expect(await again.POLLS.poll("p1").vote("no")).toEqual({ yes: 1, no: 1 });
    again.close();
  });

  it("gives clients the same env over their database capability, as their credential", async () => {
    const t = await pollsDatabase("client-env");
    const member = await clientOf(new DatabaseCapability(env, t.member, t.databaseId, ORIGIN)).client.env<{ POLLS: any }>();
    expect(member.CALLER).toMatchObject({ uid: t.member.uid });
    expect(Object.keys(member)).toEqual(["CALLER", "DB", "POLLS"]);
    expect(await member.POLLS.poll("p2").vote("yes")).toEqual({ yes: 1 });
    expect(await failure(member.DB.query({ collection: "ballots" }))).toMatchObject({ code: "RULE_DENIED" });
    // What arrives over RPC is checked, as everywhere else.
    expect(await failure(member.DB.query({ collection: "notes", limit: 1000 }))).toMatchObject({
      code: "INVALID_QUERY",
      message: expect.stringContaining("Invalid arguments to query(): limit"),
    });
    member.close();

    // Owners bypass `allow invoke`, as they do every rule.
    const owner = await clientOf(new DatabaseCapability(env, t.owner, t.databaseId, ORIGIN)).client.env<{ ADMIN: any }>();
    expect(Object.keys(owner)).toEqual(["CALLER", "DB", "ADMIN", "POLLS"]);
    expect(await owner.ADMIN.wipe()).toBe("wiped");
    owner.close();

    // env needs a credential that reads, like code does.
    const writeOnly = { ...t.member, scopes: ["data:write"] };
    expect(await failure(clientOf(new DatabaseCapability(env, writeOnly, t.databaseId, ORIGIN)).client.env())).toMatchObject({
      code: "FORBIDDEN_SCOPE",
    });
  });

  it("enforces code_execute's 50-fetch cap and shares the run session across env.DB.binding() and env.DB.env() (M3)", async () => {
    const t = await setup("fetch-cap-env-db");
    await t.dbStub.rulesApply(t.owner, {
      rules: `
match /flamingo:bindings/PROXY {
  allow invoke: if request.auth != null;
}
match /flamingo:apis/proxy {
  allow invoke: if request.auth != null;
}
`,
    });
    await t.backend.apisInstall(t.owner, {
      databaseId: t.databaseId,
      id: "proxy",
      api: {
        name: "PROXY",
        hosts: ["api.example.com"],
        paths: ["/"],
        methods: ["GET"],
        auth: { type: "none" },
      } as never,
    });
    await t.backend.bindingsInstall(t.owner, {
      databaseId: t.databaseId,
      name: "PROXY",
      binding: {
        description: "Calls api.example.com/x.",
        source: `export default class Proxy {
          #calls = 0;
          async ping() {
            this.#calls += 1;
            if (this.#calls === 1) console.log("proxy ping started");
            const res = await fetch("https://api.example.com/x");
            await res.text();
            return this.#calls;
          }
        }`,
      },
    });

    const origFetch = globalThis.fetch;
    let upstreamCalls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      if (req.url.startsWith("https://api.example.com/")) {
        upstreamCalls += 1;
        return new Response("ok");
      }
      return origFetch(input, init);
    }) as typeof fetch;

    try {
      // 1. 51 calls via env.DB.binding("PROXY") must hit the 50-fetch cap.
      upstreamCalls = 0;
      const viaBinding = await failure(
        t.backend.codeExecute(t.member, {
          databaseId: t.databaseId,
          code: `export default async function (env) {
            const b = await env.DB.binding("PROXY");
            await Promise.all(Array.from({ length: 50 }, () => b.ping()));
            return await b.ping();
          }`,
        }),
      );
      expect(viaBinding).toMatchObject({
        code: "INVALID_QUERY",
        message: expect.stringContaining("at most 50 times"),
      });
      expect(upstreamCalls).toBe(50);

      // 2. Discovering via env.DB.env() and calling the binding 51 times must hit the same 50-fetch cap.
      upstreamCalls = 0;
      const viaEnv = await failure(
        t.backend.codeExecute(t.member, {
          databaseId: t.databaseId,
          code: `export default async function (env) {
            const info = await env.DB.env();
            const b = await env.DB.binding(info.bindings[0]);
            await Promise.all(Array.from({ length: 50 }, () => b.ping()));
            return await b.ping();
          }`,
        }),
      );
      expect(viaEnv).toMatchObject({
        code: "INVALID_QUERY",
        message: expect.stringContaining("at most 50 times"),
      });
      expect(upstreamCalls).toBe(50);

      // 3. Mixed calls across env.PROXY and env.DB.binding("PROXY") summing to 51 share the same budget.
      upstreamCalls = 0;
      const mixed = await failure(
        t.backend.codeExecute(t.member, {
          databaseId: t.databaseId,
          code: `export default async function (env) {
            const b = await env.DB.binding("PROXY");
            await Promise.all([
              ...Array.from({ length: 25 }, () => env.PROXY.ping()),
              ...Array.from({ length: 25 }, () => b.ping()),
            ]);
            await b.ping();
            return "bypassed";
          }`,
        }),
      );
      expect(mixed).toMatchObject({
        code: "INVALID_QUERY",
        message: expect.stringContaining("at most 50 times"),
      });
      expect(upstreamCalls).toBe(50);

      // 4. Within budget, env.PROXY and env.DB.binding("PROXY") share one instance and log into the run's logs.
      upstreamCalls = 0;
      const shared = await t.backend.codeExecute(t.member, {
        databaseId: t.databaseId,
        code: `export default async function (env) {
          const info = await env.DB.env();
          const first = await env.PROXY.ping();
          const b = await env.DB.binding("PROXY");
          const second = await b.ping();
          return { bindings: info.bindings, first, second };
        }`,
      });
      expect(shared.result).toEqual({ bindings: ["PROXY"], first: 1, second: 2 });
      expect(upstreamCalls).toBe(2);
      expect(await bindingLogs(t, "PROXY")).toContain("proxy ping started");
    } finally {
      globalThis.fetch = origFetch;
    }
  }, 30_000);
});
