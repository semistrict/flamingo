import { describe, expect, it } from "vitest";
import {
  ENV_TYPES,
  FlamingoError,
  parseDocumentPath,
  toFlamingoError,
  type AuthContext,
  type BatchOperation,
  type RecordEnvelope,
  type WatchEvent,
} from "@flamingo/protocol";
import { CodeRunner, MAX_CODE_FETCHES, type CodeDatabase, type CodeRunRecord, type StoredBinding } from "./runner.ts";
import {
  codeCallerOf,
  type ApiGrantSnapshot,
  type BindingHost,
  type CodeHost,
  type CodeLogs,
  type CodeModule,
  type InspectedModule,
  type CodeOutcome,
  type CodeRuntime,
  type OpenOutcome,
} from "./runtime.ts";

type Env = Record<string, any>;
type Log = (message: string) => void;
/** A fake binding class: its constructor gets `env` and `log`; its methods are the binding's API. */
type FakeClass = new (env: Env, log: Log) => object;

/**
 * Builds `env` from a host the way a real harness does: `CALLER`, `DB` (code's: the caller's
 * database; a binding's: with no rules), and per binding an object whose methods reach that
 * binding's instance for the run (started on first use).
 */
function envOf(host: CodeHost | BindingHost): Env {
  const env: Env = { CALLER: host.caller, DB: host.db };
  for (const name of host.bindings) {
    env[name] = new Proxy(
      {},
      {
        get:
          (_t, method) =>
          async (...args: unknown[]) =>
            ((await host.binding(name)) as Record<string, (...a: unknown[]) => unknown>)[String(method)]!(...args),
      },
    );
  }
  return env;
}

/** Runs registered functions as code and registered classes as bindings: a module's source names which. */
class FakeRuntime implements CodeRuntime {
  readonly code = new Map<string, (env: Env, log: Log) => unknown>();
  readonly classes = new Map<string, FakeClass>();
  readonly loaded: CodeModule[] = [];
  /** Every binding host handed out, in order. */
  readonly bindingHosts: BindingHost[] = [];
  readonly closed: string[] = [];

  async execute(module: CodeModule, host: CodeHost): Promise<CodeOutcome> {
    this.loaded.push(module);
    const handler = this.code.get(module.source)!;
    const logs: CodeLogs["logs"] = [];
    const log = (message: string) => logs.push({ level: "info", message });
    try {
      return { ok: true, value: (await handler(envOf(host), log)) ?? null, logs, droppedLogs: 0 };
    } catch (err) {
      return { ok: false, thrown: thrownOf(err), logs, droppedLogs: 0 };
    }
  }

  async open(module: CodeModule, host: BindingHost): Promise<OpenOutcome> {
    this.loaded.push(module);
    this.bindingHosts.push(host);
    const logs: CodeLogs["logs"] = [];
    const log = (message: string) => logs.push({ level: "info", message });
    const cls = this.classes.get(module.source)!;
    try {
      const instance = new cls(envOf(host), log);
      return {
        ok: true,
        binding: {
          instance,
          close: async () => {
            this.closed.push(module.source);
            return { logs, droppedLogs: 0 };
          },
        },
      };
    } catch (err) {
      return { ok: false, thrown: thrownOf(err), logs, droppedLogs: 0 };
    }
  }

  /** Its methods, and declarations of them as a runtime would extract them from the source. */
  async inspect(module: CodeModule): Promise<InspectedModule> {
    const cls = this.classes.get(module.source);
    const methods = cls ? Object.getOwnPropertyNames(cls.prototype).filter((m) => m !== "constructor") : [];
    return { methods, types: `export default class {\n${methods.map((m) => `  ${m}(): Promise<unknown>;\n`).join("")}}\n`, typeWarnings: [] };
  }
}

function thrownOf(err: unknown) {
  const e = err instanceof Error ? err : new Error(String(err));
  return { name: e.name, message: e.message, ...(err instanceof FlamingoError ? { error: err.toEnvelope().error } : {}) };
}

class FakeDatabase {
  readonly docs = new Map<string, RecordEnvelope>();
  readonly calls: Array<{ bindingId: string | null; scopes: string[]; op: string }> = [];
  /** Live watches, by collection: each change is delivered to them, as a live query engine would. */
  readonly watchers = new Set<{ collection: string; onChange: (event: WatchEvent) => unknown }>();
  #seq = 0;
  readable = (_path: string) => true;

  put(path: string, data: Record<string, unknown>): void {
    const { collectionPath, id } = parseDocumentPath(path);
    const previous = this.docs.get(path);
    const version = (previous?.version ?? 0) + 1;
    this.docs.set(path, {
      id,
      path,
      collection: collectionPath,
      version,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      ownerId: null,
      sessionId: null,
      createdBy: null,
      updatedBy: null,
      data,
    });
    const record = this.docs.get(path)!;
    this.#notify(collectionPath, previous ? { type: "update", seq: ++this.#seq, record, previous } : { type: "create", seq: ++this.#seq, record });
  }

  #notify(collection: string, event: WatchEvent): void {
    for (const watcher of this.watchers) if (watcher.collection === collection) void watcher.onChange(event);
  }

  as(auth: AuthContext): CodeDatabase {
    const bindingId = auth.bindingId ?? null;
    const call = (op: string) => this.calls.push({ bindingId, scopes: auth.scopes, op });
    return {
      get: async (path) => {
        call(`get ${path}`);
        // Security Rules: they never apply to a binding.
        if (!bindingId && !this.readable(path)) throw new FlamingoError("RULE_DENIED", `Denied ${path}.`);
        return this.docs.get(path) ?? null;
      },
      query: async (request) => {
        call(`query ${request.collection}`);
        const records = [...this.docs.values()].filter((r) => r.collection === request.collection);
        return { records, nextCursor: null, ops: { read: records.length, write: 0, delete: 0, quotaRemaining: 1 } };
      },
      watch: async (query, onChange) => {
        call(`watch ${query.collection}`);
        const watcher = { collection: query.collection, onChange };
        this.watchers.add(watcher);
        const records = [...this.docs.values()].filter((r) => r.collection === query.collection);
        await onChange({ type: "snapshot", seq: this.#seq, records });
        return { close: () => void this.watchers.delete(watcher) };
      },
      batch: async (operations: BatchOperation[]) => {
        const results = operations.map((op) => {
          call(op.op);
          if (op.op === "create") {
            this.put(`${op.collection}/${op.id}`, op.data);
            return this.docs.get(`${op.collection}/${op.id}`);
          }
          if (op.op === "update") {
            const prev = this.docs.get(op.path)!;
            this.put(op.path, { ...prev.data, ...op.data });
            return this.docs.get(op.path);
          }
          this.docs.delete(op.path);
          return { deleted: true, path: op.path };
        });
        return { results };
      },
    };
  }
}

const CALLER: AuthContext = {
  orgId: "org_1",
  principalType: "user",
  uid: "usr_1",
  issuer: null,
  member: null,
  dbRoles: [],
  agent: null,
  session: null,
  claims: {},
  scopes: ["data:read"],
};

/** `bindings`: every stored binding; `allowed`: those `allow invoke` lets the caller use (default: all). */
function setup(
  bindings: Record<string, { description?: string }> = {},
  allowed?: string[],
  options?: { apiGrants?: (auth: AuthContext, apiId: string) => Promise<ApiGrantSnapshot> },
) {
  const runtime = new FakeRuntime();
  const db = new FakeDatabase();
  const records: Array<{ auth: AuthContext; run: CodeRunRecord }> = [];
  const starts: Array<{ bindingId: string | null; name: string }> = [];
  const fetched: Array<{ bindingId: string | null; url: string }> = [];
  /** What each authorization was for: a run is counted, a connection is not. */
  const prepared: Array<"execution" | "connection"> = [];
  const stored: StoredBinding[] = Object.entries(bindings).map(([name, b]) => ({
    name,
    definition: { description: b.description ?? name, source: name },
  }));
  const usable = allowed ?? stored.map((b) => b.name);
  const runner = new CodeRunner({
    runtime,
    listBindings: async () => stored.filter((b) => usable.includes(b.name)),
    prepareExecution: async (auth) => {
      prepared.push("execution");
      return { caller: codeCallerOf(auth), bindings: usable, allBindings: stored.map((b) => b.name) };
    },
    prepareConnection: async (auth) => {
      prepared.push("connection");
      return { caller: codeCallerOf(auth), bindings: usable, allBindings: stored.map((b) => b.name) };
    },
    prepareBinding: async (auth, name) => {
      starts.push({ bindingId: auth.bindingId ?? null, name });
      return stored.find((b) => b.name === name)!;
    },
    database: (auth) => db.as(auth),
    // What a page gets: the database as whoever `current()` says, on each call.
    callerDatabase: (current) =>
      new Proxy({} as CodeDatabase, {
        get: (_target, method: keyof CodeDatabase) => async (...args: unknown[]) =>
          (db.as(current())[method] as (...a: unknown[]) => unknown)(...args),
      }),
    fetch: async (auth, request) => {
      fetched.push({ bindingId: auth.bindingId ?? null, url: request.url });
      return new Response("pong");
    },
    ...(options?.apiGrants ? { apiGrants: options.apiGrants } : {}),
    record: async (auth, run) => {
      records.push({ auth, run });
    },
  });
  return { runner, runtime, db, records, starts, fetched, prepared };
}

async function failure(promise: Promise<unknown>): Promise<FlamingoError> {
  try {
    await promise;
  } catch (err) {
    return toFlamingoError(err);
  }
  throw new Error("expected a failure");
}

describe("CodeRunner", () => {
  it("gives code the caller, the database as the caller and the stored bindings it may use: no network", async () => {
    const { runner, runtime, db, records } = setup({ TASKS: {}, AUDIT: {} }, ["TASKS"]);
    db.put("tasks/a", { done: false });
    runtime.classes.set(
      "TASKS",
      class {
        readonly #env: Env;
        constructor(env: Env) {
          this.#env = env;
        }
        async count() {
          return (await this.#env.DB.query({ collection: "tasks" })).records.length;
        }
      },
    );
    let host!: CodeHost;
    const real = runtime.execute.bind(runtime);
    runtime.execute = async (module, h) => {
      host = h;
      return real(module, h);
    };
    runtime.code.set("count", async (env, log) => {
      const n = await env.TASKS.count();
      log(`counted ${n}`);
      const audit = await host.binding("AUDIT").then(
        () => "allowed",
        (e: FlamingoError) => e.code,
      );
      return { n, audit, keys: Object.keys(env).sort(), fetch: "fetch" in host };
    });
    await expect(runner.execute(CALLER, "count")).resolves.toEqual({
      result: { n: 1, audit: "NOT_FOUND", keys: ["CALLER", "DB", "TASKS"], fetch: false },
      logs: [{ level: "info", message: "counted 1" }],
    });
    expect(records.map((r) => r.run.binding)).toEqual(["TASKS", null]);
    expect(runtime.loaded[0]!.key).toBeNull();
  });

  it("gives code env.DB as its caller, as a page's: Security Rules apply, and it stops working with the run", async () => {
    const { runner, runtime, db } = setup();
    db.put("notes/open", { text: "hi" });
    db.put("notes/secret", { text: "no" });
    db.readable = (path) => path !== "notes/secret";
    let leaked: Env | undefined;
    runtime.code.set("read", async (env) => {
      leaked = env;
      const open = await env.DB.get("notes/open");
      const secret = await env.DB.get("notes/secret").then(
        () => "read",
        (e: FlamingoError) => e.code,
      );
      return { open: open.data.text, secret };
    });
    await expect(runner.execute(CALLER, "read")).resolves.toMatchObject({ result: { open: "hi", secret: "RULE_DENIED" } });
    // As the caller, never as a binding.
    expect(db.calls.filter((c) => c.op.startsWith("get"))).toEqual([
      { bindingId: null, scopes: ["data:read"], op: "get notes/open" },
      { bindingId: null, scopes: ["data:read"], op: "get notes/secret" },
    ]);
    await expect(leaked!.DB.get("notes/open")).rejects.toThrow("already finished");
  });

  it("starts one instance per binding per run, on first use, shared by the code and the other bindings", async () => {
    const { runner, runtime, starts } = setup({ COUNTER: {}, TWICE: {}, UNUSED: {} });
    let constructed = 0;
    runtime.classes.set(
      "COUNTER",
      class {
        n = 0;
        constructor() {
          constructed++;
        }
        async bump() {
          return ++this.n;
        }
      },
    );
    runtime.classes.set(
      "TWICE",
      class {
        readonly #env: Env;
        constructor(env: Env) {
          this.#env = env;
        }
        async bump() {
          await this.#env.COUNTER.bump();
          return this.#env.COUNTER.bump();
        }
      },
    );
    runtime.code.set("count", async (env) => [await env.COUNTER.bump(), await env.TWICE.bump(), await env.COUNTER.bump()]);
    await expect(runner.execute(CALLER, "count")).resolves.toMatchObject({ result: [1, 3, 4] });
    // A new run, a new instance.
    await expect(runner.execute(CALLER, "count")).resolves.toMatchObject({ result: [1, 3, 4] });
    expect(constructed).toBe(2);
    expect(starts.map((s) => s.name)).toEqual(["COUNTER", "TWICE", "COUNTER", "TWICE"]);
    expect(runtime.closed.sort()).toEqual(["COUNTER", "COUNTER", "TWICE", "TWICE"]);
  });

  it("hands code a binding's objects as they are: their methods are called directly, not through the runner", async () => {
    const { runner, runtime, db, starts } = setup({ TASKS: {} });
    db.put("tasks/a", { open: true });
    db.put("tasks/b", { open: true });
    class Task {
      readonly #env: Env;
      readonly path: string;
      constructor(env: Env, path: string) {
        this.#env = env;
        this.path = path;
      }
      async close() {
        await this.#env.DB.update(this.path, { open: false });
        return this.path;
      }
    }
    runtime.classes.set(
      "TASKS",
      class {
        readonly #env: Env;
        constructor(env: Env) {
          this.#env = env;
        }
        async open() {
          const { records } = await this.#env.DB.query({ collection: "tasks" });
          return records.map((r: RecordEnvelope) => new Task(this.#env, r.path));
        }
      },
    );
    runtime.code.set("close", async (env) => Promise.all((await env.TASKS.open()).map((t: Task) => t.close())));
    await expect(runner.execute(CALLER, "close")).resolves.toMatchObject({ result: ["tasks/a", "tasks/b"] });
    expect([...db.docs.values()].map((d) => d.data.open)).toEqual([false, false]);
    expect(starts).toEqual([{ bindingId: null, name: "TASKS" }]);
  });

  it("gives bindings every stored binding and the database with no Security Rules, like a service key, for the caller", async () => {
    const { runner, runtime, db } = setup({ VOTES: {}, LEDGER: {} }, ["VOTES"]);
    db.put("polls/p", { yes: 0 });
    db.readable = () => false;
    runtime.classes.set(
      "LEDGER",
      class {
        readonly #env: Env;
        constructor(env: Env) {
          this.#env = env;
        }
        async note(uid: string) {
          return this.#env.DB.create("ledger", { uid }, { id: uid });
        }
      },
    );
    runtime.classes.set(
      "VOTES",
      class {
        readonly #env: Env;
        constructor(env: Env) {
          this.#env = env;
        }
        async cast(poll: string) {
          // Bindings decide for themselves what the caller may do.
          if (!this.#env.CALLER.uid) throw new Error("sign in to vote");
          const current = await this.#env.DB.get(poll);
          await this.#env.DB.update(poll, { yes: current.data.yes + 1 });
          await this.#env.LEDGER.note(this.#env.CALLER.uid);
          return { caller: this.#env.CALLER, keys: Object.keys(this.#env).sort() };
        }
      },
    );
    runtime.code.set("vote", async (env) => env.VOTES.cast("polls/p"));
    // A forged bindingId on the incoming credential means nothing: only the runner names bindings.
    const { result } = await runner.execute({ ...CALLER, claims: { name: "Ada" }, bindingId: "VOTES" }, "vote");
    expect(result).toMatchObject({ caller: { uid: "usr_1", name: "Ada" }, keys: ["CALLER", "DB", "LEDGER", "VOTES"] });
    expect(result).not.toHaveProperty("caller.binding");
    // A read-only caller's binding still writes: it is trusted server code, with its own credential.
    expect(db.calls).toEqual([
      { bindingId: "VOTES", scopes: ["data:read", "data:write"], op: "get polls/p" },
      { bindingId: "VOTES", scopes: ["data:read", "data:write"], op: "update" },
      { bindingId: "LEDGER", scopes: ["data:read", "data:write"], op: "create" },
    ]);
    expect(db.docs.get("polls/p")!.data).toEqual({ yes: 1 });
  });

  it("reports what code throws as CODE_ERROR with its console output, and Flamingo errors from bindings unchanged", async () => {
    const { runner, runtime } = setup({ STRICT: {}, BROKEN: {} });
    runtime.code.set("boom", async (_env, log) => {
      log("about to fail");
      throw new Error("boom");
    });
    expect(await failure(runner.execute(CALLER, "boom"))).toMatchObject({
      code: "CODE_ERROR",
      details: { error: "Error", logs: [{ level: "info", message: "about to fail" }] },
    });

    runtime.classes.set(
      "STRICT",
      class {
        readonly #log: Log;
        constructor(_env: Env, log: Log) {
          this.#log = log;
        }
        async check() {
          this.#log("binding internals");
          throw new FlamingoError("RULE_DENIED", "Only reviewers may close polls.");
        }
      },
    );
    runtime.code.set("strict", async (env) => env.STRICT.check());
    const denied = await failure(runner.execute(CALLER, "strict"));
    expect(denied).toMatchObject({ code: "RULE_DENIED", message: "Only reviewers may close polls." });
    // A binding's console output stays in the database log.
    expect(JSON.stringify(denied.details)).not.toContain("binding internals");

    runtime.code.set("caught", async (env) => env.STRICT.check().catch((e: FlamingoError) => `caught ${e.message}`));
    await expect(runner.execute(CALLER, "caught")).resolves.toMatchObject({ result: expect.stringContaining("caught") });

    runtime.classes.set(
      "BROKEN",
      class {
        constructor() {
          throw new TypeError("no config");
        }
      },
    );
    runtime.code.set("broken", async (env) => env.BROKEN.anything());
    expect(await failure(runner.execute(CALLER, "broken"))).toMatchObject({
      code: "CODE_ERROR",
      message: "Starting env.BROKEN threw TypeError: no config",
      details: { binding: "BROKEN" },
    });
  });

  it("logs each binding instance's console output when its run ends", async () => {
    const { runner, runtime, records } = setup({ CHATTY: {} });
    runtime.classes.set(
      "CHATTY",
      class {
        readonly #log: Log;
        constructor(_env: Env, log: Log) {
          this.#log = log;
        }
        async hi(n: number) {
          this.#log(`hi ${n}`);
        }
      },
    );
    runtime.code.set("chat", async (env) => {
      await env.CHATTY.hi(1);
      await env.CHATTY.hi(2);
    });
    await runner.execute(CALLER, "chat");
    expect(records.map((r) => [r.auth.bindingId ?? null, r.run.binding, r.run.logs.map((l) => l.message)])).toEqual([
      ["CHATTY", "CHATTY", ["hi 1", "hi 2"]],
      [null, null, []],
    ]);
  });

  it("lets bindings call outside APIs, at most a set number of times per run", async () => {
    const { runner, runtime, fetched } = setup({ WEATHER: {} });
    runtime.classes.set(
      "WEATHER",
      class {
        readonly #host: BindingHost;
        constructor() {
          this.#host = runtime.bindingHosts.at(-1)!;
        }
        async today(times = 1) {
          let text = "";
          for (let i = 0; i < times; i++) text = await (await this.#host.fetch(new Request("https://api.example.com/x"))).text();
          return text;
        }
      },
    );
    runtime.code.set("fetch", async (env) => env.WEATHER.today());
    await expect(runner.execute(CALLER, "fetch")).resolves.toMatchObject({ result: "pong" });
    expect(fetched).toEqual([{ bindingId: "WEATHER", url: "https://api.example.com/x" }]);
    runtime.code.set("flood", async (env) => env.WEATHER.today(MAX_CODE_FETCHES + 1));
    expect((await failure(runner.execute(CALLER, "flood"))).message).toContain(`at most ${MAX_CODE_FETCHES} times`);
  });

  it("holds a connection's bindings (a page's or client's env) until it closes: one instance each, shared by every call", async () => {
    const { runner, runtime, starts, records, prepared } = setup({ COUNTER: {}, TWICE: {}, ADMIN: {} }, ["COUNTER", "TWICE"]);
    runtime.classes.set(
      "COUNTER",
      class {
        n = 0;
        constructor(_env: Env, log: Log) {
          log("counter started");
        }
        async bump() {
          return ++this.n;
        }
      },
    );
    runtime.classes.set(
      "TWICE",
      class {
        readonly #env: Env;
        constructor(env: Env) {
          this.#env = env;
        }
        async bump() {
          // A binding reaches the others the connection holds: the same instances.
          await this.#env.COUNTER.bump();
          return this.#env.COUNTER.bump();
        }
      },
    );
    const connection = await runner.connect({ ...CALLER, bindingId: "ADMIN" });
    expect(connection.caller).toMatchObject({ uid: "usr_1" });
    // Only what `allow invoke` admits; whoever connects is never a binding.
    expect(connection.bindings).toEqual(["COUNTER", "TWICE"]);
    const counter = (await connection.binding("COUNTER")) as { bump(): Promise<number> };
    expect(await counter.bump()).toBe(1);
    expect(await ((await connection.binding("TWICE")) as { bump(): Promise<number> }).bump()).toBe(3);
    expect(await ((await connection.binding("COUNTER")) as { bump(): Promise<number> }).bump()).toBe(4);
    expect(await failure(connection.binding("ADMIN"))).toMatchObject({ code: "NOT_FOUND" });
    expect(starts).toEqual([
      { bindingId: null, name: "COUNTER" },
      { bindingId: null, name: "TWICE" },
    ]);
    // Another connection: instances of its own.
    const other = await runner.connect(CALLER);
    expect(await ((await other.binding("COUNTER")) as { bump(): Promise<number> }).bump()).toBe(1);
    await other.close();
    // Connecting is not a run: only the bindings it starts are counted (prepareBinding).
    expect(prepared).toEqual(["connection", "connection"]);
    expect(runtime.closed).toEqual(["COUNTER"]);

    await connection.close();
    expect(runtime.closed.sort()).toEqual(["COUNTER", "COUNTER", "TWICE"]);
    expect(records.filter((r) => r.run.binding === "COUNTER").map((r) => r.run.logs)).toEqual([
      [{ level: "info", message: "counter started" }],
      [{ level: "info", message: "counter started" }],
    ]);
    expect(await failure(connection.binding("COUNTER"))).toMatchObject({
      message: "This connection's env is closed: its bindings no longer work.",
      hint: "Get env again (db.env()).",
    });
  });

  it("lets a binding follow a live query and pass its changes on, until it closes the watch or its run or connection ends", async () => {
    const { runner, runtime, db } = setup({ POLLS: {} });
    db.put("polls/p1", { votes: 0 });
    runtime.classes.set(
      "POLLS",
      class {
        readonly #env: Env;
        constructor(env: Env) {
          this.#env = env;
        }
        /** Pass each change on to whoever asked (a page's callback, in real life). */
        async follow(onChange: (change: string) => void) {
          return this.#env.DB.watch({ collection: "polls" }, (event: WatchEvent) =>
            onChange(event.type === "snapshot" ? `snapshot ${event.records.length}` : event.type === "error" ? "error" : `${event.type} ${event.record.id}`),
          );
        }
        async badWatch() {
          return this.#env.DB.watch({ collection: "" }, () => {});
        }
      },
    );
    const seen: string[] = [];
    const connection = await runner.connect(CALLER);
    const polls = (await connection.binding("POLLS")) as { follow(cb: (change: string) => void): Promise<{ close(): void }>; badWatch(): Promise<unknown> };

    // The records now, then each change as it commits, whoever made it.
    const watch = await polls.follow((change) => seen.push(change));
    db.put("polls/p2", { votes: 0 });
    db.put("polls/p1", { votes: 1 });
    expect(seen).toEqual(["snapshot 1", "create p2", "update p1"]);
    // Closed: no more changes.
    watch.close();
    db.put("polls/p3", { votes: 0 });
    expect(seen).toHaveLength(3);

    // A watch left open closes with its connection.
    await polls.follow((change) => seen.push(change));
    expect(seen.at(-1)).toBe("snapshot 3");
    await connection.close();
    db.put("polls/p4", { votes: 0 });
    expect(seen.at(-1)).toBe("snapshot 3");
    expect(db.watchers.size).toBe(0);

    // The query is checked, as everywhere.
    const again = await runner.connect(CALLER);
    const fresh = (await again.binding("POLLS")) as typeof polls;
    expect(await failure(fresh.badWatch())).toMatchObject({ code: "INVALID_QUERY", message: expect.stringContaining("env.DB.watch()") });
    await again.close();

    // In a run, the same: its watches close when it ends.
    runtime.code.set("watch", async (env) => {
      await env.POLLS.follow(() => {});
      return db.watchers.size;
    });
    await expect(runner.execute(CALLER, "watch")).resolves.toMatchObject({ result: 1 });
    expect(db.watchers.size).toBe(0);
  });

  it("bounds a connection's outside API calls by quota alone, not a run's budget", async () => {
    const { runner, runtime, fetched } = setup({ WEATHER: {} });
    runtime.classes.set(
      "WEATHER",
      class {
        readonly #host: BindingHost;
        constructor() {
          this.#host = runtime.bindingHosts.at(-1)!;
        }
        async today(times: number) {
          for (let i = 0; i < times; i++) await this.#host.fetch(new Request("https://api.example.com/x"));
          return times;
        }
      },
    );
    const connection = await runner.connect(CALLER);
    const weather = (await connection.binding("WEATHER")) as { today(times: number): Promise<number> };
    await expect(weather.today(MAX_CODE_FETCHES + 1)).resolves.toBe(MAX_CODE_FETCHES + 1);
    expect(fetched).toHaveLength(MAX_CODE_FETCHES + 1);
    await connection.close();
  });

  it("stops a run's env, and its bindings' database, once the run ends", async () => {
    const { runner, runtime } = setup({ TASKS: {} });
    let leakedCode: Env | null = null;
    let leakedBinding: Env | null = null;
    runtime.classes.set(
      "TASKS",
      class {
        constructor(env: Env) {
          leakedBinding = env;
        }
        async ping() {
          return "pong";
        }
      },
    );
    runtime.code.set("leak", async (env) => {
      leakedCode = env;
      return env.TASKS.ping();
    });
    await runner.execute(CALLER, "leak");
    await expect(leakedCode!.TASKS.ping()).rejects.toThrow("already finished");
    await expect(leakedBinding!.DB.get("tasks/a")).rejects.toThrow("already finished");
    expect(runtime.closed).toEqual(["TASKS"]);
  });

  it("describes env: the caller, the database and each binding (methods, declarations from its source, source when readable)", async () => {
    const { runner, runtime, db } = setup({ BILLING: { description: "Charge customers." } });
    runtime.classes.set(
      "BILLING",
      class {
        async charge() {
          return 1;
        }
        async refund() {
          return 0;
        }
      },
    );
    await expect(runner.describe(CALLER)).resolves.toEqual([
      expect.objectContaining({ name: "CALLER", kind: "caller" }),
      expect.objectContaining({ name: "DB", kind: "database" }),
      { name: "BILLING", kind: "binding", description: "Charge customers.", methods: ["charge", "refund"] },
    ]);
    await expect(runner.describe(CALLER, "DB")).resolves.toMatchObject({ types: ENV_TYPES, description: expect.stringContaining("Security Rules decide") });
    await expect(runner.describe(CALLER, "BILLING")).resolves.toMatchObject({
      types: "export default class {\n  charge(): Promise<unknown>;\n  refund(): Promise<unknown>;\n}\n",
      source: "BILLING",
    });
    // Whether the source shows is the caller's Security Rules' call, never a binding's.
    db.readable = (path) => !path.startsWith("flamingo:bindings/");
    expect(await runner.describe({ ...CALLER, bindingId: "BILLING" }, "BILLING")).not.toHaveProperty("source");
    expect(await failure(runner.describe(CALLER, "NOPE"))).toMatchObject({ code: "NOT_FOUND" });
  });

  it("forwards binding apiGrants with the binding's auth (matching fetch), validates apiId, and enforces the closed-session guard", async () => {
    const calls: Array<{ uid: string | null; bindingId: string | null | undefined; scopes: string[]; apiId: string }> = [];
    const sampleSnapshot: ApiGrantSnapshot = {
      state: "ready",
      resources: [{ kind: "lambda_fn", id: "fn-billing", label: "Billing Worker" }],
      orgResources: [
        { kind: "lambda_fn", id: "fn-billing", label: "Billing Worker" },
        { kind: "lambda_fn", id: "fn-search", label: "Search Indexer" },
      ],
    };
    const { runner, runtime } = setup({ GATEKEEPER: {} }, undefined, {
      apiGrants: async (auth, apiId) => {
        calls.push({ uid: auth.uid, bindingId: auth.bindingId, scopes: auth.scopes, apiId });
        return sampleSnapshot;
      },
    });
    let leakedHost: BindingHost | null = null;
    runtime.classes.set(
      "GATEKEEPER",
      class {
        readonly #host: BindingHost;
        constructor() {
          this.#host = runtime.bindingHosts.at(-1)!;
          leakedHost = this.#host;
        }
        async check(apiId: unknown) {
          return this.#host.apiGrants!(apiId as string);
        }
      },
    );
    let codeHost!: CodeHost;
    const realExecute = runtime.execute.bind(runtime);
    runtime.execute = async (module, host) => {
      codeHost = host;
      return realExecute(module, host);
    };
    runtime.code.set("grants", async (env) => ({
      hasCodeApiGrants: "apiGrants" in codeHost,
      grants: await env.GATEKEEPER.check("  aws_ops  "),
    }));

    // Even with a forged bindingId on the incoming auth, apiGrants receives the running binding's real bindingId (matching fetch).
    await expect(runner.execute({ ...CALLER, bindingId: "FORGED" }, "grants")).resolves.toMatchObject({
      result: {
        hasCodeApiGrants: false,
        grants: sampleSnapshot,
      },
    });
    expect(calls).toEqual([{ uid: "usr_1", bindingId: "GATEKEEPER", scopes: ["data:read", "data:write"], apiId: "aws_ops" }]);

    // Closed-session guard: calling apiGrants after the run ended fails cleanly.
    expect(await failure(leakedHost!.apiGrants!("aws_ops"))).toMatchObject({
      code: "INVALID_QUERY",
      message: expect.stringContaining("already finished"),
    });

    // Invalid apiId (empty, whitespace-only, non-string) fails with INVALID_QUERY.
    for (const badId of ["", "   ", null, 42]) {
      runtime.code.set("bad", async (env) => env.GATEKEEPER.check(badId));
      expect(await failure(runner.execute(CALLER, "bad"))).toMatchObject({
        code: "INVALID_QUERY",
        message: expect.stringContaining("non-empty API id"),
      });
    }

    // When CodeEnvironment.apiGrants is omitted, BindingHost.apiGrants resolves to a not_connection snapshot.
    const withoutProvider = setup({ EMPTY: {} });
    withoutProvider.runtime.classes.set(
      "EMPTY",
      class {
        readonly #host: BindingHost;
        constructor() {
          this.#host = withoutProvider.runtime.bindingHosts.at(-1)!;
        }
        async grants() {
          return this.#host.apiGrants!("ops");
        }
      },
    );
    withoutProvider.runtime.code.set("empty", async (env) => env.EMPTY.grants());
    await expect(withoutProvider.runner.execute(CALLER, "empty")).resolves.toMatchObject({
      result: { state: "not_connection", resources: [], orgResources: [] },
    });
  });
});
