import { describe, expect, it } from "vitest";
import { ENV_TYPES, type LogsQueryResponse } from "@flamingo/protocol";
import { failure, setup } from "./code-setup.ts";
import { applyTestRulesDo, deployTestConfigDo } from "./git-site-helper.ts";

const VOTES = `export default class Votes {
  /** Vote once in a poll, as whoever calls. */
  async cast(poll) {
    const doc = await this.env.DB.get("polls/" + poll);
    if (!doc) throw new Error("no such poll");
    const voter = this.env.CALLER.uid;
    if (doc.data.voters.includes(voter)) throw new Error("already voted");
    await this.env.DB.update(doc.path, { votes: { $inc: 1 }, voters: { $addUnique: [voter] } });
    console.log("vote counted");
    return doc.data.votes + 1;
  }
  async tally(poll) {
    return (await this.env.DB.get("polls/" + poll)).data.votes;
  }
  _private() {}
}`;

describe("code_execute and stored bindings (Git-deployed)", () => {
  it("deploys only valid bindings whose module loads as a class with methods, and only for owners", async () => {
    const t = await setup("install");
    const binding = { description: "Votes in polls.", source: VOTES };
    expect(
      await failure(deployTestConfigDo(t.dbStub, t.member, { bindings: { VOTES: binding } })),
    ).toMatchObject({
      code: "FORBIDDEN_SCOPE",
    });
    await expect(
      deployTestConfigDo(t.dbStub, t.owner, {
        bindings: { VOTES: { ...binding, source: "export default async () => 1;" } },
      }),
    ).rejects.toThrow(/must export a class/);
    await expect(
      deployTestConfigDo(t.dbStub, t.owner, {
        bindings: { VOTES: { ...binding, source: "export default class {}" } },
      }),
    ).rejects.toThrow(/at least one method/);
    await expect(
      deployTestConfigDo(t.dbStub, t.owner, { bindings: { DB: binding } }),
    ).rejects.toThrow(/gitReceivePack failed/);
    await expect(
      deployTestConfigDo(t.dbStub, t.owner, { bindings: { CALLER: binding } }),
    ).rejects.toThrow(/gitReceivePack failed/);

    await deployTestConfigDo(t.dbStub, t.owner, { bindings: { VOTES: binding } });
    await expect(t.backend.codeDescribe(t.owner, { databaseId: t.databaseId })).resolves.toEqual([
      expect.objectContaining({ name: "CALLER", kind: "caller" }),
      expect.objectContaining({ name: "DB", kind: "database" }),
      { name: "VOTES", kind: "binding", description: "Votes in polls.", methods: ["cast", "tally"] },
    ]);
    await deployTestConfigDo(t.dbStub, t.owner, { bindings: { VOTES: null } });
    await expect(t.backend.bindingsList(t.owner, { databaseId: t.databaseId })).resolves.toEqual({
      bindings: [],
    });
  });

  it("gives code the caller, the database and the stored bindings: outside APIs only through bindings", async () => {
    const t = await setup("execute");
    await t.backend.recordsMutate(t.owner, {
      databaseId: t.databaseId,
      operations: [
        { op: "create", collection: "tasks", id: "a", data: { status: "open" } },
        { op: "create", collection: "tasks", id: "b", data: { status: "done" } },
      ],
    });
    await deployTestConfigDo(t.dbStub, t.owner, {
      bindings: {
        REPORTS: {
          description: "Open-task reports.",
          source: `export default class {
            async openTasks() {
              const { records } = await this.env.DB.query({ collection: "tasks", where: { status: "open" } });
              await this.env.DB.create("reports", { open: records.length }, { id: "r1" });
              return records.length;
            }
          }`,
        },
      },
    });
    const res = await t.backend.codeExecute(t.owner, {
      databaseId: t.databaseId,
      code: `export default async function (env) {
        const open = await env.REPORTS.openTasks();
        let blocked;
        try { await fetch("https://example.com/"); } catch (err) { blocked = err.message; }
        console.log("open", open);
        return { open, blocked, keys: Object.keys(env).sort(), me: env.CALLER.name };
      }`,
    });
    expect(res).toEqual({
      result: { open: 1, blocked: expect.stringContaining("no network"), keys: ["CALLER", "DB", "REPORTS"], me: "Owner" },
      logs: [{ level: "info", message: "open 1" }],
    });
    expect((await t.readDoc("reports/r1"))!.data).toEqual({ open: 1 });

    const thrown = await failure(t.backend.codeExecute(t.owner, { databaseId: t.databaseId, code: `export default async () => { console.warn("before"); throw new Error("boom"); }` }));
    expect(thrown).toMatchObject({ code: "CODE_ERROR", details: { error: "Error", logs: [{ level: "warn", message: "before" }] } });
    expect((await failure(t.backend.codeExecute(t.owner, { databaseId: t.databaseId, code: `export default class {}` }))).message).toContain(
      "must export a function",
    );
    const logs = (await t.backend.logsQuery(t.owner, { databaseId: t.databaseId, sources: ["code"] })) as LogsQueryResponse;
    expect(logs.entries.filter((e) => e.route === "code_execute").map((e) => [e.route, e.level])).toEqual([
      ["code_execute", "error"],
      ["code_execute", "error"],
      ["code_execute", "warn"],
      ["code_execute", "info"],
    ]);
  });

  it("gives code env.DB as its caller, the same capability a page's env.DB is: Security Rules apply, flamingo: is read-only", async () => {
    const t = await setup("caller-db");
    await applyTestRulesDo(t.dbStub, t.owner, {
      rules: `
match /notes/{note} {
  allow read, write: if request.auth != null;
}
match /secrets/{secret} {
  allow read, write: if false;
}
`,
    });
    await t.dbStub.createRecord(t.owner, "secrets", { text: "hidden" }, { id: "s1" });
    const res = await t.backend.codeExecute(t.member, {
      databaseId: t.databaseId,
      code: `export default async function (env) {
        const created = await env.DB.create("notes", { text: "hi" }, { id: "n1" });
        await env.DB.update(created.path, { text: "hello" });
        const { records } = await env.DB.query({ collection: "notes" });
        const secret = await env.DB.get("secrets/s1").then(() => "read", (err) => [err.name, err.code]);
        const apiWrite = await env.DB.create("flamingo:apis", { name: "x" }).then(() => "wrote", (err) => err.code);
        return { texts: records.map((r) => r.data.text), secret, page: apiWrite };
      }`,
    });
    expect(res.result).toEqual({ texts: ["hello"], secret: ["FlamingoError", "RULE_DENIED"], page: "FORBIDDEN_SCOPE" });
    // Written as the member, as anything they write directly.
    expect((await t.readDoc("notes/n1"))!.createdBy).toMatchObject({ actorId: t.member.uid, actorType: "user" });

    // A Flamingo error code lets through comes back unchanged.
    expect(
      await failure(t.backend.codeExecute(t.member, { databaseId: t.databaseId, code: `export default (env) => env.DB.get("secrets/s1")` })),
    ).toMatchObject({ code: "RULE_DENIED" });
    // A read-only credential cannot write through it, and an owner cannot write flamingo: either.
    expect(
      await failure(t.backend.codeExecute(t.reader, { databaseId: t.databaseId, code: `export default (env) => env.DB.create("notes", { text: "no" })` })),
    ).toMatchObject({ code: "FORBIDDEN_SCOPE" });
    expect(
      await failure(t.backend.codeExecute(t.owner, { databaseId: t.databaseId, code: `export default (env) => env.DB.delete("flamingo:bindings/X")` })),
    ).toMatchObject({ code: "FORBIDDEN_SCOPE", message: expect.stringContaining("cannot write to 'flamingo:bindings/X'") });
    // The owner reads what rules keep from members (owners bypass rules, as on a page).
    await expect(
      t.backend.codeExecute(t.owner, { databaseId: t.databaseId, code: `export default async (env) => (await env.DB.get("secrets/s1")).data.text` }),
    ).resolves.toMatchObject({ result: "hidden" });
  });

  it("puts the bindings a caller may use in env; bindings are trusted server code that Security Rules never judge", async () => {
    const t = await setup("bindings");
    // Polls are locked down: nobody reaches them directly, only through bindings.
    await deployTestConfigDo(t.dbStub, t.owner, {
      rules: `
match /flamingo:bindings/VOTES {
  allow invoke: if request.auth != null;
}
match /polls/{poll} {
  allow read, write: if false;
}
`,
      bindings: {
        VOTES: { description: "Votes in polls.", source: VOTES },
        ADMIN: {
          description: "Resets polls.",
          source: "export default class { async reset() { await this.env.DB.update('polls/p1', { votes: 0 }); } }",
        },
      },
    });
    await t.dbStub.createRecord(t.owner, "polls", { votes: 0, voters: [] }, { id: "p1" });

    // Members cannot read or write polls themselves…
    expect(await failure(t.dbStub.updateRecord(t.member, "polls/p1", { votes: 100 }))).toMatchObject({ code: "RULE_DENIED" });
    expect(await failure(t.dbStub.getRecord(t.member, "polls/p1"))).toMatchObject({ code: "RULE_DENIED" });
    // …and see only the bindings `allow invoke` admits them to…
    await expect(t.backend.codeDescribe(t.member, { databaseId: t.databaseId })).resolves.toMatchObject([{ name: "CALLER" }, { name: "DB" }, { name: "VOTES" }]);
    // …but vote through the binding, which decides for itself what its caller may do (once each).
    // Code reaches the instance's public methods only, never its this.env.
    const res = await t.backend.codeExecute(t.member, {
      databaseId: t.databaseId,
      code: `export default async function (env) {
        const after = await env.VOTES.cast("p1");
        let again;
        try { await env.VOTES.cast("p1"); } catch (err) { again = err.message; }
        const hidden = await env.VOTES.env.then(() => "reachable", (err) => err.message);
        return { after, again, admin: typeof env.ADMIN, hidden, tally: await env.VOTES.tally("p1") };
      }`,
    });
    expect(res.result).toEqual({ after: 1, again: expect.stringContaining("already voted"), admin: "undefined", hidden: expect.stringContaining("does not implement"), tally: 1 });
    // The binding's console output goes to the log, not to the member.
    expect(res.logs).toEqual([]);
    expect((await t.readDoc("polls/p1"))!.data).toEqual({ votes: 1, voters: [t.member.uid] });
    const logs = (await t.backend.logsQuery(t.owner, { databaseId: t.databaseId, sources: ["code"] })) as LogsQueryResponse;
    expect(logs.entries.filter((e) => e.route === "VOTES").map((e) => e.message)).toEqual(["vote counted"]);

    // Like a service key, a binding writes whatever its caller's credential: a read-only one votes too.
    await expect(
      t.backend.codeExecute(t.reader, { databaseId: t.databaseId, code: `export default (env) => env.VOTES.tally("p1")` }),
    ).resolves.toMatchObject({ result: 1 });
  });

  it("hands code a binding's objects by reference: their methods are called directly, pipelined", async () => {
    const t = await setup("objects");
    await t.backend.recordsMutate(t.owner, {
      databaseId: t.databaseId,
      operations: [
        { op: "create", collection: "tasks", id: "a", data: { title: "Pay rent", due: "2026-12-01", status: "open" } },
        { op: "create", collection: "tasks", id: "b", data: { title: "Call mom", due: "2026-12-05", status: "open" } },
        { op: "create", collection: "tasks", id: "c", data: { title: "Ship it", due: "2026-12-31", status: "open" } },
      ],
    });
    await deployTestConfigDo(t.dbStub, t.owner, {
      rules: `match /flamingo:bindings/{b} { allow invoke: if request.auth != null; }`,
      bindings: {
        TASKS: {
          description: "Tasks, as objects.",
          source: `import { RpcTarget } from "cloudflare:workers";
          class Task extends RpcTarget {
            #db; #record;
            constructor(db, record) { super(); this.#db = db; this.#record = record; }
            get title() { return this.#record.data.title; }
            async close(reason) {
              await this.#db.update(this.#record.path, { status: "closed", reason });
              return this.#record.path;
            }
          }
          export default class Tasks {
            async overdue(today) {
              const { records } = await this.env.DB.query({ collection: "tasks", where: { status: "open", due: { $lt: today } }, orderBy: [{ field: "due" }] });
              return records.map((r) => new Task(this.env.DB, r));
            }
            async get(id) {
              const record = await this.env.DB.get("tasks/" + id);
              if (!record) throw new Error("no task " + id);
              return new Task(this.env.DB, record);
            }
            async broken() {
              return this.env.DB.get("");
            }
          }`,
        },
      },
    });
    const res = await t.backend.codeExecute(t.member, {
      databaseId: t.databaseId,
      code: `export default async function (env) {
        const overdue = await env.TASKS.overdue("2026-12-07");
        const titles = await Promise.all(overdue.map((task) => task.title));
        const closed = await Promise.all(overdue.map((task) => task.close("overdue")));
        const piped = await env.TASKS.get("c").close("pipelined");
        return { titles, closed, piped };
      }`,
    });
    expect(res.result).toEqual({ titles: ["Pay rent", "Call mom"], closed: ["tasks/a", "tasks/b"], piped: "tasks/c" });
    expect((await t.readDoc("tasks/a"))!.data).toMatchObject({ status: "closed", reason: "overdue" });
    expect((await t.readDoc("tasks/c"))!.data).toMatchObject({ status: "closed", reason: "pipelined" });

    // A Flamingo error inside a binding reaches the code, and then the caller, unchanged; other throws as CODE_ERROR.
    expect(
      await failure(t.backend.codeExecute(t.member, { databaseId: t.databaseId, code: `export default (env) => env.TASKS.broken()` })),
    ).toMatchObject({ code: "INVALID_QUERY", message: "env.DB.get() takes a document path." });
    expect(
      await failure(t.backend.codeExecute(t.member, { databaseId: t.databaseId, code: `export default (env) => env.TASKS.get("zzz").close("x")` })),
    ).toMatchObject({ code: "CODE_ERROR", message: expect.stringContaining("no task zzz") });
  });

  it("passes a binding's objects back and on as themselves, and settles calls like promises", async () => {
    const t = await setup("faces");
    await deployTestConfigDo(t.dbStub, t.owner, {
      bindings: {
        SHELF: {
          description: "Books, as objects.",
          source: `import { RpcTarget } from "cloudflare:workers";
          class Book extends RpcTarget {
            #title;
            constructor(title) { super(); this.#title = title; }
            get title() { return this.#title; }
            async fail() { throw new Error(this.#title + " is checked out"); }
          }
          export default class Shelf {
            async book(title) { return new Book(title); }
            async titles(books) { return Promise.all(books.map((book) => book.title)); }
          }`,
        },
        LIBRARY: {
          description: "Lends the shelf's books.",
          source: `export default class Library {
            async lend(title) { return this.env.SHELF.book(title); }
            async lendAll(titles) { return { books: await Promise.all(titles.map((title) => this.env.SHELF.book(title))) }; }
          }`,
        },
      },
    });
    const res = await t.backend.codeExecute(t.owner, {
      databaseId: t.databaseId,
      code: `export default async function (env) {
        const dune = await env.SHELF.book("Dune");
        const copy = dune.dup();
        const { books } = await env.LIBRARY.lendAll(["Emma", "Ulysses"]);   // another binding's objects, in a plain object
        let settled = false;
        const caught = await env.SHELF.book("Kim").fail().catch((err) => err.message).finally(() => { settled = true; });
        return {
          titles: await env.SHELF.titles([dune, copy, ...books]),            // objects back as arguments, in an array
          lent: await env.LIBRARY.lend("Beloved").title,                     // pipelined through two bindings
          caught,
          settled,
        };
      }`,
    });
    expect(res.result).toEqual({
      titles: ["Dune", "Dune", "Emma", "Ulysses"],
      lent: "Beloved",
      caught: expect.stringContaining("Kim is checked out"),
      settled: true,
    });
  });

  it("describes env entries (DB's types; a binding's declarations, from its TypeScript, and source) and lists installed bindings", async () => {
    const t = await setup("describe");
    const GREETER = `/** Greets people. */
export default class Greeter {
  /** A greeting for \`name\`. */
  async hello(name: string): Promise<string> {
    return "hello " + name;
  }
}`;
    await deployTestConfigDo(t.dbStub, t.owner, {
      bindings: { GREETER: { description: "Greets people.", source: GREETER } },
    });
    const [greeterRow] = await t.dbStub.listBindings(t.owner);
    expect(greeterRow?.typeWarnings ?? []).toEqual([]);
    await expect(t.backend.codeDescribe(t.owner, { databaseId: t.databaseId, name: "DB" })).resolves.toMatchObject({
      types: ENV_TYPES,
      description: expect.stringContaining("Security Rules decide"),
    });
    await expect(t.backend.codeDescribe(t.owner, { databaseId: t.databaseId, name: "GREETER" })).resolves.toEqual({
      name: "GREETER",
      kind: "binding",
      description: "Greets people.",
      methods: ["hello"],
      types: `/** Greets people. */
export default class Greeter {
\t/** A greeting for \`name\`. */
\thello(name: string): Promise<string>;
}
`,
      source: GREETER,
    });
    expect(await failure(t.backend.codeDescribe(t.owner, { databaseId: t.databaseId, name: "NOPE" }))).toMatchObject({ code: "NOT_FOUND" });

    // JavaScript is TypeScript too; what its declarations cannot say exactly comes back as warnings.
    const ADMIN = "export default class { async reset(everything) { return everything; } }";
    await deployTestConfigDo(t.dbStub, t.owner, {
      bindings: { ADMIN: { description: "Owners only.", source: ADMIN } },
    });
    const adminRow = (await t.dbStub.listBindings(t.owner)).find((b) => b.name === "ADMIN");
    expect(adminRow?.typeWarnings).toEqual([
      "1:36: TS9011: Parameter must have an explicit type annotation with --isolatedDeclarations.",
      "1:30: TS9008: Method must have an explicit return type annotation with --isolatedDeclarations.",
    ]);

    // bindings_manage({ action: "list" }): every definition, by name.
    await expect(t.backend.bindingsList(t.owner, { databaseId: t.databaseId })).resolves.toEqual({
      bindings: [
        { name: "ADMIN", description: "Owners only.", source: ADMIN, version: 1, updatedAt: expect.any(String) },
        { name: "GREETER", description: "Greets people.", source: GREETER, version: 1, updatedAt: expect.any(String) },
      ],
    });
  });

  it("runs TypeScript, code and bindings alike, and refuses or fails what does not compile", async () => {
    const t = await setup("typescript");
    await deployTestConfigDo(t.dbStub, t.owner, {
      bindings: {
        COUNTER: {
          description: "Counts.",
          source: `import { RpcTarget } from "cloudflare:workers";
          interface Step { by: number }
          class Tally extends RpcTarget {
            #n = 0;
            add({ by }: Step): number { return (this.#n += by); }
          }
          export default class Counter {
            declare private env: unknown;
            start(): Tally { return new Tally(); }
          }`,
        },
      },
    });
    const res = await t.backend.codeExecute(t.owner, {
      databaseId: t.databaseId,
      code: `type Env = { COUNTER: { start(): { add(step: { by: number }): Promise<number> } } };
      export default async function (env: Env): Promise<number> {
        const tally = env.COUNTER.start();
        await tally.add({ by: 2 });
        return tally.add({ by: 3 } satisfies { by: number });
      }`,
    });
    expect(res.result).toBe(5);

    await expect(
      deployTestConfigDo(t.dbStub, t.owner, {
        bindings: {
          BROKEN: { description: "Does not compile.", source: "export default class { go(: string) {} }" },
        },
      }),
    ).rejects.toThrow(/does not compile: 1:27: Unexpected token/);
    expect(
      await failure(t.backend.codeExecute(t.owner, { databaseId: t.databaseId, code: "export default async function (env: {) {}" })),
    ).toMatchObject({ code: "CODE_ERROR", message: expect.stringContaining("does not compile: 1:38: Unexpected token") });
  });

  it("lets bindings, and only bindings, call installed outside APIs with fetch", async () => {
    const t = await setup("fetch");
    const origFetch = globalThis.fetch;
    const upstream: Array<{ url: string; authorization: string | null }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      if (req.url.startsWith("https://api.example.com/")) {
        upstream.push({ url: req.url, authorization: req.headers.get("Authorization") });
        return Response.json({ temp: 21 });
      }
      return origFetch(input, init);
    }) as typeof fetch;
    try {
      await deployTestConfigDo(t.dbStub, t.owner, {
        apis: {
          weather: {
            name: "WEATHER",
            hosts: ["api.example.com"],
            paths: ["/"],
            methods: ["GET"],
            auth: { type: "headers", headers: { Authorization: { $secret: "Bearer secret-weather-key" } }, query: {} },
          },
        },
        bindings: {
          WEATHER: {
            description: "Today's weather.",
            source: `export default class {
              async today() {
                const { temp } = await (await fetch("https://api.example.com/today")).json();
                await this.env.DB.create("readings", { temp }, { id: "today" });
                return temp;
              }
            }`,
          },
        },
      });
      await expect(
        t.backend.codeExecute(t.owner, { databaseId: t.databaseId, code: `export default (env) => env.WEATHER.today()` }),
      ).resolves.toMatchObject({ result: 21 });
      // Agent code itself has no network, even to an installed API.
      expect(
        (await failure(t.backend.codeExecute(t.owner, { databaseId: t.databaseId, code: `export default () => fetch("https://api.example.com/today")` })))
          .message,
      ).toContain("no network");
      expect(upstream).toEqual([{ url: "https://api.example.com/today", authorization: "Bearer secret-weather-key" }]);
      expect((await t.readDoc("readings/today"))!.data).toEqual({ temp: 21 });
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
