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
import { CodeRunner, MAX_BINDING_CALLS, type CodeDatabase, type CodeRunRecord, type StoredBinding } from "./runner.ts";
import { codeCallerOf, type BindingHost, type CodeHost, type CodeModule, type CodeOutcome, type CodeRuntime } from "./runtime.ts";

type Env = Record<string, any>;

/** Builds `env` from a host the way a real harness does: `CALLER`, `DB` for bindings only, and a proxy per binding. */
function envOf(host: CodeHost | BindingHost): Env {
  const env: Env = { CALLER: host.caller, ...("db" in host ? { DB: host.db } : {}) };
  for (const name of host.bindings) {
    env[name] = new Proxy({}, { get: (_t, method) => (...args: unknown[]) => host.callBinding(name, String(method), args) });
  }
  return env;
}

/** Runs registered functions as code: a module's source names its handler. */
class FakeRuntime implements CodeRuntime {
  readonly code = new Map<string, (env: Env, log: (m: string) => void) => unknown>();
  readonly classes = new Map<string, Record<string, (this: { env: Env; log: (m: string) => void }, ...args: any[]) => unknown>>();
  readonly loaded: CodeModule[] = [];

  async execute(module: CodeModule, host: CodeHost): Promise<CodeOutcome> {
    this.loaded.push(module);
    const handler = this.code.get(module.source)!;
    return this.#outcome((log) => handler(envOf(host), log));
  }

  async invoke(module: CodeModule, method: string, args: unknown[], host: BindingHost): Promise<CodeOutcome> {
    this.loaded.push(module);
    const methods = this.classes.get(module.source)!;
    return this.#outcome((log) => {
      const fn = methods[method];
      if (!fn) throw new TypeError(`no method ${method}`);
      return fn.apply({ env: envOf(host), log }, args);
    });
  }

  async inspect(module: CodeModule): Promise<{ methods: string[] }> {
    return { methods: Object.keys(this.classes.get(module.source) ?? {}) };
  }

  async #outcome(run: (log: (m: string) => void) => unknown): Promise<CodeOutcome> {
    const logs: CodeOutcome["logs"] = [];
    const log = (message: string) => logs.push({ level: "info", message });
    try {
      return { ok: true, value: (await run(log)) ?? null, logs, droppedLogs: 0 };
    } catch (err) {
      const e = err instanceof Error ? err : new Error(String(err));
      return {
        ok: false,
        thrown: { name: e.name, message: e.message, ...(err instanceof FlamingoError ? { error: err.toEnvelope().error } : {}) },
        logs,
        droppedLogs: 0,
      };
    }
  }
}

class FakeDatabase {
  readonly docs = new Map<string, RecordEnvelope>();
  readonly calls: Array<{ bindingId: string | null; op: string }> = [];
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
    return {
      get: async (path) => {
        this.calls.push({ bindingId, op: `get ${path}` });
        if (!this.readable(path)) throw new FlamingoError("RULE_DENIED", `Denied ${path}.`);
        return this.docs.get(path) ?? null;
      },
      query: async (request) => {
        this.calls.push({ bindingId, op: `query ${request.collection}` });
        const records = [...this.docs.values()].filter((r) => r.collection === request.collection);
        return { records, nextCursor: null, ops: { read: records.length, write: 0, delete: 0, quotaRemaining: 1 } };
      },
      batch: async (operations: BatchOperation[]) => {
        const results = operations.map((op) => {
          this.calls.push({ bindingId, op: op.op });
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
  scopes: ["*"],
};

function setup(bindings: Record<string, { description?: string; types?: string }> = {}) {
  const runtime = new FakeRuntime();
  const db = new FakeDatabase();
  const records: Array<{ auth: AuthContext; run: CodeRunRecord }> = [];
  const invokes: Array<{ bindingId: string | null; name: string }> = [];
  const fetched: Array<{ bindingId: string | null; url: string }> = [];
  const stored: StoredBinding[] = Object.entries(bindings).map(([name, b]) => ({
    name,
    definition: { description: b.description ?? name, source: name, ...(b.types ? { types: b.types } : {}) },
  }));
  const runner = new CodeRunner({
    runtime,
    listBindings: async () => stored,
    prepareExecution: async (auth) => ({ bindings: stored, caller: codeCallerOf(auth) }),
    prepareBindingCall: async (auth, name) => {
      invokes.push({ bindingId: auth.bindingId ?? null, name });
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
  return { runner, runtime, db, records, invokes, fetched };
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
  it("gives code only the caller and the stored bindings: no database, no network", async () => {
    const { runner, runtime, db, records } = setup({ Tasks: {} });
    db.put("tasks/a", { done: false });
    runtime.classes.set("Tasks", {
      async count() {
        return (await this.env.DB.query({ collection: "tasks" })).records.length;
      },
    });
    let host!: CodeHost;
    const real = runtime.execute.bind(runtime);
    runtime.execute = async (module, h) => {
      host = h;
      return real(module, h);
    };
    runtime.code.set("count", async (env, log) => {
      const n = await env.Tasks.count();
      log(`counted ${n}`);
      return { n, keys: Object.keys(env).sort(), db: "db" in host, fetch: "fetch" in host };
    });
    await expect(runner.execute(CALLER, "count")).resolves.toEqual({
      result: { n: 1, keys: ["CALLER", "Tasks"], db: false, fetch: false },
      logs: [{ level: "info", message: "counted 1" }],
    });
    expect(db.calls).toEqual([{ bindingId: "Tasks", op: "query tasks" }]);
    expect(records.map((r) => r.run.binding)).toEqual(["Tasks", null]);
    expect(runtime.loaded[0]!.key).toBeNull();
  });

  it("puts each stored binding the caller may use in env, running its methods as the caller with the binding stamped", async () => {
    const { runner, runtime, db, invokes } = setup({ Billing: {} });
    db.put("accounts/a", { balance: 10 });
    runtime.classes.set("Billing", {
      async charge(path: string, amount: number) {
        const account = await this.env.DB.get(path);
        await this.env.DB.update(path, { balance: account.data.balance - amount });
        return account.data.balance - amount;
      },
    });
    runtime.code.set("pay", async (env) => env.Billing.charge("accounts/a", 3));
    await expect(runner.execute(CALLER, "pay")).resolves.toMatchObject({ result: 7 });
    expect(db.calls).toEqual([
      { bindingId: "Billing", op: "get accounts/a" },
      { bindingId: "Billing", op: "update" },
    ]);
    expect(invokes).toEqual([{ bindingId: null, name: "Billing" }]);
    expect(runtime.loaded[1]!.key).toMatch(/^[0-9a-f]{64}$/);
  });

  it("gives code env.CALLER, naming the binding running", async () => {
    const { runner, runtime } = setup({ Who: {} });
    runtime.classes.set("Who", {
      async am() {
        return this.env.CALLER;
      },
    });
    runtime.code.set("who", async (env) => ({ outer: env.CALLER, inner: await env.Who.am() }));
    const { result } = await runner.execute({ ...CALLER, claims: { name: "Ada" } }, "who");
    expect(result).toMatchObject({ outer: { uid: "usr_1", name: "Ada", binding: null }, inner: { uid: "usr_1", name: "Ada", binding: "Who" } });
  });

  it("lets bindings call bindings, each judged as the binding that calls", async () => {
    const { runner, runtime, invokes } = setup({ Orders: {}, Stock: {} });
    runtime.classes.set("Stock", {
      async reserve() {
        return "reserved";
      },
    });
    runtime.classes.set("Orders", {
      async place() {
        return this.env.Stock.reserve();
      },
    });
    runtime.code.set("order", async (env) => env.Orders.place());
    await expect(runner.execute(CALLER, "order")).resolves.toMatchObject({ result: "reserved" });
    expect(invokes).toEqual([
      { bindingId: null, name: "Orders" },
      { bindingId: "Orders", name: "Stock" },
    ]);
  });

  it("refuses bindings that are not in env, and methods that are not methods", async () => {
    const { runner, runtime, invokes } = setup({ Billing: {} });
    runtime.classes.set("Billing", {});
    let host!: CodeHost;
    const real = runtime.execute.bind(runtime);
    runtime.execute = async (module, h) => {
      host = h;
      return real(module, h);
    };
    runtime.code.set("probe", async () => {
      const refused = [];
      for (const attempt of [
        () => host.callBinding("Nope", "x", []),
        () => host.callBinding("Billing", "constructor", []),
        () => host.callBinding("Billing", "a b", []),
        () => host.callBinding("Billing", "x", "not a list" as never),
      ]) {
        refused.push(await attempt().then(() => "allowed", (e: FlamingoError) => e.code));
      }
      return refused;
    });
    await expect(runner.execute(CALLER, "probe")).resolves.toMatchObject({
      result: ["NOT_FOUND", "INVALID_QUERY", "INVALID_QUERY", "INVALID_QUERY"],
    });
    expect(invokes).toEqual([]);
  });

  it("reports what code throws as CODE_ERROR with its console output, and Flamingo errors unchanged", async () => {
    const { runner, runtime } = setup({ Strict: {} });
    runtime.code.set("boom", async (_env, log) => {
      log("about to fail");
      throw new Error("boom");
    });
    expect(await failure(runner.execute(CALLER, "boom"))).toMatchObject({
      code: "CODE_ERROR",
      details: { error: "Error", logs: [{ level: "info", message: "about to fail" }] },
    });

    runtime.classes.set("Strict", {
      async check() {
        this.log("binding internals");
        throw new FlamingoError("RULE_DENIED", "No.");
      },
    });
    runtime.code.set("strict", async (env) => env.Strict.check());
    const denied = await failure(runner.execute(CALLER, "strict"));
    expect(denied).toMatchObject({ code: "RULE_DENIED", details: { binding: "Strict", method: "check" } });
    // A binding's console output stays in the database log.
    expect(JSON.stringify(denied.details)).not.toContain("binding internals");

    runtime.code.set("caught", async (env) => env.Strict.check().catch((e: FlamingoError) => `caught ${e.message}`));
    await expect(runner.execute(CALLER, "caught")).resolves.toMatchObject({ result: expect.stringContaining("caught") });
  });

  it("checks the credential's scopes on every database call a binding makes", async () => {
    const { runner, runtime, db } = setup({ Tasks: {} });
    db.put("tasks/a", {});
    const reader = { ...CALLER, scopes: ["data:read"] };
    runtime.classes.set("Tasks", {
      async read() {
        return (await this.env.DB.get("tasks/a")).id;
      },
      async write() {
        return this.env.DB.create("tasks", {}, { id: "b" });
      },
    });
    runtime.code.set("read", async (env) => env.Tasks.read());
    runtime.code.set("write", async (env) => env.Tasks.write());
    await expect(runner.execute(reader, "read")).resolves.toMatchObject({ result: "a" });
    expect(await failure(runner.execute(reader, "write"))).toMatchObject({
      code: "FORBIDDEN_SCOPE",
      details: { requiredScope: "data:write", binding: "Tasks" },
    });
  });

  it("lets bindings call outside APIs as the caller, with the binding stamped", async () => {
    const { runner, runtime, fetched } = setup({ Weather: {} });
    let host!: BindingHost;
    const real = runtime.invoke.bind(runtime);
    runtime.invoke = async (module, method, args, h) => {
      host = h;
      return real(module, method, args, h);
    };
    runtime.classes.set("Weather", {
      async today() {
        return (await host.fetch(new Request("https://api.example.com/x"))).text();
      },
    });
    runtime.code.set("fetch", async (env) => env.Weather.today());
    await expect(runner.execute(CALLER, "fetch")).resolves.toMatchObject({ result: "pong" });
    expect(fetched).toEqual([{ bindingId: "Weather", url: "https://api.example.com/x" }]);
  });

  it("stops a run's env working once the run ends", async () => {
    const { runner, runtime } = setup({ Tasks: {} });
    let leakedCode: Env | null = null;
    let leakedBinding: Env | null = null;
    runtime.classes.set("Tasks", {
      async grab() {
        leakedBinding = this.env;
      },
    });
    runtime.code.set("leak", async (env) => {
      leakedCode = env;
      await env.Tasks.grab();
      return "ok";
    });
    await runner.execute(CALLER, "leak");
    await expect(leakedCode!.Tasks.grab()).rejects.toThrow("already finished");
    await expect(leakedBinding!.DB.get("tasks/a")).rejects.toThrow("already finished");
  });

  it("limits how deep bindings call bindings, and how many calls one run makes", async () => {
    const { runner, runtime } = setup({ Loop: {}, Many: {} });
    runtime.classes.set("Loop", {
      async go() {
        return this.env.Loop.go();
      },
    });
    runtime.classes.set("Many", {
      async one() {
        return 1;
      },
    });
    runtime.code.set("loop", async (env) => env.Loop.go());
    expect((await failure(runner.execute(CALLER, "loop"))).message).toContain("at most 8 deep");
    runtime.code.set("many", async (env) => {
      for (let i = 0; i <= MAX_BINDING_CALLS; i++) await env.Many.one();
    });
    expect((await failure(runner.execute(CALLER, "many"))).message).toContain(`at most ${MAX_BINDING_CALLS} binding calls`);
  });

  it("describes env: the caller and each binding (methods, types, source when readable), and DB's types for binding authors", async () => {
    const { runner, runtime, db } = setup({ Billing: { description: "Charge customers.", types: "interface Billing { charge(): Promise<number> }" } });
    runtime.classes.set("Billing", {
      async charge() {
        return 1;
      },
      async refund() {
        return 0;
      },
    });
    await expect(runner.describe(CALLER)).resolves.toEqual([
      expect.objectContaining({ name: "CALLER", kind: "caller" }),
      { name: "Billing", kind: "binding", description: "Charge customers.", methods: ["charge", "refund"] },
    ]);
    // DB is not in code_execute's env, but its declarations are there for whoever writes bindings.
    await expect(runner.describe(CALLER, "DB")).resolves.toMatchObject({ types: ENV_TYPES, description: expect.stringContaining("Only inside stored bindings") });
    await expect(runner.describe(CALLER, "Billing")).resolves.toMatchObject({ types: expect.stringContaining("charge"), source: "Billing" });
    db.readable = (path) => !path.startsWith("flamingo:bindings/");
    expect(await runner.describe(CALLER, "Billing")).not.toHaveProperty("source");
    expect(await failure(runner.describe(CALLER, "Nope"))).toMatchObject({ code: "NOT_FOUND" });
  });
});
