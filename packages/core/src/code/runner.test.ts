import { describe, expect, it } from "vitest";
import {
  ENV_TYPES,
  FlamingoError,
  parseDocumentPath,
  toFlamingoError,
  type AuthContext,
  type BatchOperation,
  type RecordEnvelope,
} from "@flamingo/protocol";
import { CodeRunner, MAX_CODE_FETCHES, type CodeDatabase, type CodeRunRecord, type StoredBinding } from "./runner.ts";
import {
  codeCallerOf,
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
 * Builds `env` from a host the way a real harness does: `CALLER`, `DB` for bindings only, and per
 * binding an object whose methods reach that binding's instance for the run (started on first use).
 */
function envOf(host: CodeHost | BindingHost): Env {
  const env: Env = { CALLER: host.caller, ...("db" in host ? { DB: host.db } : {}) };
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
  readable = (_path: string) => true;

  put(path: string, data: Record<string, unknown>): void {
    const { collectionPath, id } = parseDocumentPath(path);
    const version = (this.docs.get(path)?.version ?? 0) + 1;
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
function setup(bindings: Record<string, { description?: string }> = {}, allowed?: string[]) {
  const runtime = new FakeRuntime();
  const db = new FakeDatabase();
  const records: Array<{ auth: AuthContext; run: CodeRunRecord }> = [];
  const starts: Array<{ bindingId: string | null; name: string }> = [];
  const fetched: Array<{ bindingId: string | null; url: string }> = [];
  const stored: StoredBinding[] = Object.entries(bindings).map(([name, b]) => ({
    name,
    definition: { description: b.description ?? name, source: name },
  }));
  const usable = allowed ?? stored.map((b) => b.name);
  const runner = new CodeRunner({
    runtime,
    listBindings: async () => stored.filter((b) => usable.includes(b.name)),
    prepareExecution: async (auth) => ({ caller: codeCallerOf(auth), bindings: usable, allBindings: stored.map((b) => b.name) }),
    prepareBinding: async (auth, name) => {
      starts.push({ bindingId: auth.bindingId ?? null, name });
      return stored.find((b) => b.name === name)!;
    },
    database: (auth) => db.as(auth),
    fetch: async (auth, request) => {
      fetched.push({ bindingId: auth.bindingId ?? null, url: request.url });
      return new Response("pong");
    },
    record: async (auth, run) => {
      records.push({ auth, run });
    },
  });
  return { runner, runtime, db, records, starts, fetched };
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
  it("gives code only the caller and the stored bindings it may use: no database, no network", async () => {
    const { runner, runtime, db, records } = setup({ Tasks: {}, Audit: {} }, ["Tasks"]);
    db.put("tasks/a", { done: false });
    runtime.classes.set(
      "Tasks",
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
      const n = await env.Tasks.count();
      log(`counted ${n}`);
      const audit = await host.binding("Audit").then(
        () => "allowed",
        (e: FlamingoError) => e.code,
      );
      return { n, audit, keys: Object.keys(env).sort(), db: "db" in host, fetch: "fetch" in host };
    });
    await expect(runner.execute(CALLER, "count")).resolves.toEqual({
      result: { n: 1, audit: "NOT_FOUND", keys: ["CALLER", "Tasks"], db: false, fetch: false },
      logs: [{ level: "info", message: "counted 1" }],
    });
    expect(records.map((r) => r.run.binding)).toEqual(["Tasks", null]);
    expect(runtime.loaded[0]!.key).toBeNull();
  });

  it("starts one instance per binding per run, on first use, shared by the code and the other bindings", async () => {
    const { runner, runtime, starts } = setup({ Counter: {}, Twice: {}, Unused: {} });
    let constructed = 0;
    runtime.classes.set(
      "Counter",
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
      "Twice",
      class {
        readonly #env: Env;
        constructor(env: Env) {
          this.#env = env;
        }
        async bump() {
          await this.#env.Counter.bump();
          return this.#env.Counter.bump();
        }
      },
    );
    runtime.code.set("count", async (env) => [await env.Counter.bump(), await env.Twice.bump(), await env.Counter.bump()]);
    await expect(runner.execute(CALLER, "count")).resolves.toMatchObject({ result: [1, 3, 4] });
    // A new run, a new instance.
    await expect(runner.execute(CALLER, "count")).resolves.toMatchObject({ result: [1, 3, 4] });
    expect(constructed).toBe(2);
    expect(starts.map((s) => s.name)).toEqual(["Counter", "Twice", "Counter", "Twice"]);
    expect(runtime.closed.sort()).toEqual(["Counter", "Counter", "Twice", "Twice"]);
  });

  it("hands code a binding's objects as they are: their methods are called directly, not through the runner", async () => {
    const { runner, runtime, db, starts } = setup({ Tasks: {} });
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
      "Tasks",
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
    runtime.code.set("close", async (env) => Promise.all((await env.Tasks.open()).map((t: Task) => t.close())));
    await expect(runner.execute(CALLER, "close")).resolves.toMatchObject({ result: ["tasks/a", "tasks/b"] });
    expect([...db.docs.values()].map((d) => d.data.open)).toEqual([false, false]);
    expect(starts).toEqual([{ bindingId: null, name: "Tasks" }]);
  });

  it("gives bindings every stored binding and the database with no Security Rules, like a service key, for the caller", async () => {
    const { runner, runtime, db } = setup({ Votes: {}, Ledger: {} }, ["Votes"]);
    db.put("polls/p", { yes: 0 });
    db.readable = () => false;
    runtime.classes.set(
      "Ledger",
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
      "Votes",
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
          await this.#env.Ledger.note(this.#env.CALLER.uid);
          return { caller: this.#env.CALLER, keys: Object.keys(this.#env).sort() };
        }
      },
    );
    runtime.code.set("vote", async (env) => env.Votes.cast("polls/p"));
    // A forged bindingId on the incoming credential means nothing: only the runner names bindings.
    const { result } = await runner.execute({ ...CALLER, claims: { name: "Ada" }, bindingId: "Votes" }, "vote");
    expect(result).toMatchObject({ caller: { uid: "usr_1", name: "Ada" }, keys: ["CALLER", "DB", "Ledger", "Votes"] });
    expect(result).not.toHaveProperty("caller.binding");
    // A read-only caller's binding still writes: it is trusted server code, with its own credential.
    expect(db.calls).toEqual([
      { bindingId: "Votes", scopes: ["data:read", "data:write"], op: "get polls/p" },
      { bindingId: "Votes", scopes: ["data:read", "data:write"], op: "update" },
      { bindingId: "Ledger", scopes: ["data:read", "data:write"], op: "create" },
    ]);
    expect(db.docs.get("polls/p")!.data).toEqual({ yes: 1 });
  });

  it("reports what code throws as CODE_ERROR with its console output, and Flamingo errors from bindings unchanged", async () => {
    const { runner, runtime } = setup({ Strict: {}, Broken: {} });
    runtime.code.set("boom", async (_env, log) => {
      log("about to fail");
      throw new Error("boom");
    });
    expect(await failure(runner.execute(CALLER, "boom"))).toMatchObject({
      code: "CODE_ERROR",
      details: { error: "Error", logs: [{ level: "info", message: "about to fail" }] },
    });

    runtime.classes.set(
      "Strict",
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
    runtime.code.set("strict", async (env) => env.Strict.check());
    const denied = await failure(runner.execute(CALLER, "strict"));
    expect(denied).toMatchObject({ code: "RULE_DENIED", message: "Only reviewers may close polls." });
    // A binding's console output stays in the database log.
    expect(JSON.stringify(denied.details)).not.toContain("binding internals");

    runtime.code.set("caught", async (env) => env.Strict.check().catch((e: FlamingoError) => `caught ${e.message}`));
    await expect(runner.execute(CALLER, "caught")).resolves.toMatchObject({ result: expect.stringContaining("caught") });

    runtime.classes.set(
      "Broken",
      class {
        constructor() {
          throw new TypeError("no config");
        }
      },
    );
    runtime.code.set("broken", async (env) => env.Broken.anything());
    expect(await failure(runner.execute(CALLER, "broken"))).toMatchObject({
      code: "CODE_ERROR",
      message: "Starting env.Broken threw TypeError: no config",
      details: { binding: "Broken" },
    });
  });

  it("logs each binding instance's console output when its run ends", async () => {
    const { runner, runtime, records } = setup({ Chatty: {} });
    runtime.classes.set(
      "Chatty",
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
      await env.Chatty.hi(1);
      await env.Chatty.hi(2);
    });
    await runner.execute(CALLER, "chat");
    expect(records.map((r) => [r.auth.bindingId ?? null, r.run.binding, r.run.logs.map((l) => l.message)])).toEqual([
      ["Chatty", "Chatty", ["hi 1", "hi 2"]],
      [null, null, []],
    ]);
  });

  it("lets bindings call outside APIs, at most a set number of times per run", async () => {
    const { runner, runtime, fetched } = setup({ Weather: {} });
    runtime.classes.set(
      "Weather",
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
    runtime.code.set("fetch", async (env) => env.Weather.today());
    await expect(runner.execute(CALLER, "fetch")).resolves.toMatchObject({ result: "pong" });
    expect(fetched).toEqual([{ bindingId: "Weather", url: "https://api.example.com/x" }]);
    runtime.code.set("flood", async (env) => env.Weather.today(MAX_CODE_FETCHES + 1));
    expect((await failure(runner.execute(CALLER, "flood"))).message).toContain(`at most ${MAX_CODE_FETCHES} times`);
  });

  it("stops a run's env, and its bindings' database, once the run ends", async () => {
    const { runner, runtime } = setup({ Tasks: {} });
    let leakedCode: Env | null = null;
    let leakedBinding: Env | null = null;
    runtime.classes.set(
      "Tasks",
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
      return env.Tasks.ping();
    });
    await runner.execute(CALLER, "leak");
    await expect(leakedCode!.Tasks.ping()).rejects.toThrow("already finished");
    await expect(leakedBinding!.DB.get("tasks/a")).rejects.toThrow("already finished");
    expect(runtime.closed).toEqual(["Tasks"]);
  });

  it("describes env: the caller and each binding (methods, declarations from its source, source when readable), and DB's types for binding authors", async () => {
    const { runner, runtime, db } = setup({ Billing: { description: "Charge customers." } });
    runtime.classes.set(
      "Billing",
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
      { name: "Billing", kind: "binding", description: "Charge customers.", methods: ["charge", "refund"] },
    ]);
    // DB is not in code_execute's env, but its declarations are there for whoever writes bindings.
    await expect(runner.describe(CALLER, "DB")).resolves.toMatchObject({ types: ENV_TYPES, description: expect.stringContaining("Only inside stored bindings") });
    await expect(runner.describe(CALLER, "Billing")).resolves.toMatchObject({
      types: "export default class {\n  charge(): Promise<unknown>;\n  refund(): Promise<unknown>;\n}\n",
      source: "Billing",
    });
    // Whether the source shows is the caller's Security Rules' call, never a binding's.
    db.readable = (path) => !path.startsWith("flamingo:bindings/");
    expect(await runner.describe({ ...CALLER, bindingId: "Billing" }, "Billing")).not.toHaveProperty("source");
    expect(await failure(runner.describe(CALLER, "Nope"))).toMatchObject({ code: "NOT_FOUND" });
  });
});
