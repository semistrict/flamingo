import { describe, expect, it } from "vitest";
import {
  FlamingoError,
  parseDocumentPath,
  toFlamingoError,
  type AuthContext,
  type BatchOperation,
  type QueryRequest,
  type QueryResponse,
  type RecordEnvelope,
  type ToolDefinition,
} from "@flamingo/protocol";
import { matchesWhere } from "../query.ts";
import type { ToolDatabase } from "./access.ts";
import { MAX_MUTATION_ATTEMPTS, ToolRunner, type ToolEnvironment, type ToolRunRecord } from "./runner.ts";
import { toolRunModuleSource, type ToolCaller, type ToolHost, type ToolModule, type ToolOutcome, type ToolRuntime } from "./runtime.ts";

type Handler = (input: any, ctx: any) => unknown;

/** Runs registered functions as tool code: the module source names the function. */
class FakeRuntime implements ToolRuntime {
  readonly handlers = new Map<string, Handler>();
  readonly loaded: ToolModule[] = [];

  async run(module: ToolModule, input: unknown, caller: ToolCaller, host: ToolHost): Promise<ToolOutcome> {
    this.loaded.push(module);
    const handler = this.handlers.get(module.source);
    if (!handler) throw new Error(`no handler for ${module.source}`);
    const logs: ToolOutcome["logs"] = [];
    const ctx = {
      auth: caller,
      log: (message: string) => logs.push({ level: "info", message }),
      db: {
        get: (path: string) => host.get(path),
        query: (q: unknown) => host.query(q),
        create: (c: string, d: unknown, o?: unknown) => host.create(c, d, o),
        update: (p: string, d: unknown, o?: unknown) => host.update(p, d, o),
        delete: (p: string, o?: unknown) => host.delete(p, o),
        batch: (ops: unknown) => host.batch(ops),
      },
      tools: { call: (name: string, i: unknown) => host.callTool(name, i) },
      fetch: (url: string) => host.fetch(new Request(url)),
    };
    try {
      return { ok: true, value: await handler(input, ctx), logs, droppedLogs: 0 };
    } catch (err) {
      const thrown = err instanceof Error ? err : new Error(String(err));
      return {
        ok: false,
        thrown: {
          name: thrown.name,
          message: thrown.message,
          ...(err instanceof FlamingoError ? { error: err.toEnvelope().error } : {}),
        },
        logs,
        droppedLogs: 0,
      };
    }
  }

  async check(): Promise<null> {
    return null;
  }
}

/** An in-memory database with Flamingo's batch semantics (preconditions checked before writes). */
class FakeDatabase {
  readonly docs = new Map<string, RecordEnvelope>();
  readonly batches: Array<{ toolId: string | null; operations: BatchOperation[]; actingTools?: ReadonlyArray<string | null> }> = [];
  readonly reads: Array<{ toolId: string | null; path: string }> = [];
  /** Runs before each batch is applied (to simulate a concurrent writer). */
  beforeBatch: (() => void) | null = null;

  put(path: string, data: Record<string, unknown>): void {
    const { collectionPath, id } = parseDocumentPath(path);
    const existing = this.docs.get(path);
    this.docs.set(path, {
      id,
      path,
      collection: collectionPath,
      version: (existing?.version ?? 0) + 1,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      ownerId: null,
      sessionId: null,
      createdBy: null,
      updatedBy: null,
      data,
    });
  }

  as(auth: AuthContext): ToolDatabase {
    const toolId = auth.toolId ?? null;
    return {
      get: async (path) => {
        this.reads.push({ toolId, path });
        return this.docs.get(path) ?? null;
      },
      query: async (request) => this.query(request),
      batch: async (operations, options) => {
        this.beforeBatch?.();
        this.batches.push({ toolId, operations, ...(options?.actingTools ? { actingTools: options.actingTools } : {}) });
        return this.apply(operations);
      },
    };
  }

  query(request: QueryRequest): QueryResponse {
    const matches = [...this.docs.values()]
      .filter((r) => r.collection === request.collection && matchesWhere(r, request.where))
      .sort((a, b) => a.path.localeCompare(b.path));
    const records = matches.slice(0, request.limit);
    const nextCursor = matches.length > records.length ? records.at(-1)!.path : null;
    return { records, nextCursor, ops: { read: records.length, write: 0, delete: 0, quotaRemaining: 100 } };
  }

  apply(operations: BatchOperation[]): { results: unknown[] } {
    for (const op of operations) {
      if (op.op === "assert") {
        const version = this.docs.get(op.path)?.version ?? null;
        if (version !== op.version) throw new FlamingoError("VERSION_CONFLICT", `'${op.path}' changed.`);
      } else if (op.op === "assertQuery") {
        const page = this.query(op.query);
        const now = page.records.map((r) => ({ path: r.path, version: r.version }));
        if (JSON.stringify(now) !== JSON.stringify(op.records) || (op.nextCursor !== undefined && op.nextCursor !== page.nextCursor)) {
          throw new FlamingoError("VERSION_CONFLICT", "query changed.");
        }
      }
    }
    const results: unknown[] = [];
    for (const op of operations) {
      if (op.op === "create") {
        const path = `${op.collection}/${op.id}`;
        if (this.docs.has(path)) throw new FlamingoError("VERSION_CONFLICT", `'${path}' exists.`);
        this.put(path, op.data);
        results.push(this.docs.get(path));
      } else if (op.op === "update") {
        const existing = this.docs.get(op.path);
        if (!existing) throw new FlamingoError("NOT_FOUND", `'${op.path}' not found.`);
        const data = { ...existing.data };
        for (const [k, v] of Object.entries(op.data)) {
          data[k] = v !== null && typeof v === "object" && "$inc" in v ? Number(data[k] ?? 0) + Number((v as { $inc: number }).$inc) : v;
        }
        this.put(op.path, data);
        results.push(this.docs.get(op.path));
      } else if (op.op === "delete") {
        this.docs.delete(op.path);
        results.push({ deleted: true, path: op.path });
      } else {
        results.push({ asserted: true });
      }
    }
    return { results };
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
  claims: { name: "Ada" },
  scopes: ["*"],
};

function tool(kind: ToolDefinition["kind"], source: string, extra: Partial<ToolDefinition> = {}): ToolDefinition {
  return { description: source, kind, input: { type: "object" }, visibility: "public", source, ...extra };
}

function setup(tools: Record<string, ToolDefinition>, opts: { showLogs?: boolean } = {}) {
  const runtime = new FakeRuntime();
  const db = new FakeDatabase();
  const records: ToolRunRecord[] = [];
  const fetched: Array<{ toolId: string | null; url: string }> = [];
  const env: ToolEnvironment = {
    runtime,
    prepareCall: async (auth, name) => {
      const definition = tools[name];
      if (!definition) throw new FlamingoError("NOT_FOUND", `No tool '${name}'.`);
      if (definition.visibility === "internal" && !auth.toolId) throw new FlamingoError("NOT_FOUND", `No tool '${name}'.`);
      return {
        definition,
        caller: { uid: auth.uid, principalType: auth.principalType, name: "Ada", roles: [], agent: null, session: null, tool: auth.toolId ?? null },
        showLogs: opts.showLogs ?? true,
      };
    },
    prepareRun: async (auth) => ({
      caller: { uid: auth.uid, principalType: auth.principalType, name: "Ada", roles: [], agent: null, session: null, tool: null },
      showLogs: opts.showLogs ?? true,
    }),
    database: (auth) => db.as(auth),
    fetch: async (auth, request) => {
      fetched.push({ toolId: auth.toolId ?? null, url: request.url });
      return new Response("pong");
    },
    record: async (_auth, run) => {
      records.push(run);
    },
  };
  return { runner: new ToolRunner(env), runtime, db, records, fetched };
}

async function failure(promise: Promise<unknown>): Promise<FlamingoError> {
  try {
    await promise;
  } catch (err) {
    return toFlamingoError(err);
  }
  throw new Error("expected the call to fail");
}

describe("ToolRunner", () => {
  it("runs a query tool as its caller, validating input and output", async () => {
    const { runner, runtime, db } = setup({
      count: tool("query", "count", {
        input: { type: "object", properties: { status: { type: "string" } }, required: ["status"] },
        output: { type: "object", properties: { n: { type: "number" } }, required: ["n"] },
      }),
    });
    db.put("tasks/a", { status: "open" });
    db.put("tasks/b", { status: "done" });
    db.put("tasks/c", { status: "open" });
    runtime.handlers.set("count", async (input, ctx) => {
      ctx.log(`counting ${input.status} as ${ctx.auth.tool}`);
      const res = await ctx.db.query({ collection: "tasks", where: { status: input.status } });
      return { n: res.records.length };
    });

    await expect(runner.call(CALLER, "count", { status: "open" })).resolves.toEqual({
      result: { n: 2 },
      logs: [{ level: "info", message: "counting open as count" }],
    });
    expect((await failure(runner.call(CALLER, "count", {}))).code).toBe("INVALID_QUERY");

    runtime.handlers.set("count", async () => ({ n: "two" }));
    const bad = await failure(runner.call(CALLER, "count", { status: "open" }));
    expect(bad.code).toBe("INVALID_QUERY");
    expect(bad.message).toContain("output schema");
  });

  it("refuses writes from query tools, and network from mutations", async () => {
    const { runner, runtime } = setup({ q: tool("query", "q"), m: tool("mutation", "m") });
    runtime.handlers.set("q", (_i, ctx) => ctx.db.create("tasks", { title: "x" }));
    runtime.handlers.set("m", (_i, ctx) => ctx.fetch("https://api.example.com/"));
    expect(await failure(runner.call(CALLER, "q", {}))).toMatchObject({ code: "FORBIDDEN_SCOPE", details: { tool: "q" } });
    expect((await failure(runner.call(CALLER, "m", {}))).code).toBe("FORBIDDEN_SCOPE");
  });

  it("stages a mutation's writes and commits them once, with preconditions for what it read", async () => {
    const { runner, runtime, db } = setup({ transfer: tool("mutation", "transfer") });
    db.put("accounts/a", { balance: 10 });
    db.put("accounts/b", { balance: 0 });
    runtime.handlers.set("transfer", async (input, ctx) => {
      const from = await ctx.db.get("accounts/a");
      if (from.data.balance < input.amount) throw new Error("insufficient funds");
      const pending = await ctx.db.update("accounts/a", { balance: from.data.balance - input.amount });
      await ctx.db.update("accounts/b", { balance: { $inc: input.amount } });
      await ctx.db.create("transfers", { amount: input.amount }, { id: "t1" });
      return pending;
    });

    const res = await runner.call(CALLER, "transfer", { amount: 4 });
    expect(res.result).toEqual({ pending: true, op: "update", path: "accounts/a" });
    expect(db.docs.get("accounts/a")!.data.balance).toBe(6);
    expect(db.docs.get("accounts/b")!.data.balance).toBe(4);
    expect(db.docs.get("transfers/t1")!.data).toEqual({ amount: 4 });
    expect(db.batches).toHaveLength(1);
    expect(db.batches[0]!.operations.map((op) => op.op)).toEqual(["assert", "update", "update", "create"]);
    expect(db.batches[0]!.operations[0]).toEqual({ op: "assert", path: "accounts/a", version: 1 });
    expect(db.batches[0]!.actingTools).toEqual(["transfer", "transfer", "transfer", "transfer"]);

    const refused = await failure(runner.call(CALLER, "transfer", { amount: 100 }));
    expect(refused).toMatchObject({ code: "TOOL_ERROR", details: { tool: "transfer", error: "Error" } });
    expect(refused.message).toContain("insufficient funds");
    expect(db.batches).toHaveLength(1);
  });

  it("runs a mutation again when what it read changed before it committed", async () => {
    const { runner, runtime, db, records } = setup({ bump: tool("mutation", "bump") });
    db.put("counters/c", { n: 1 });
    let runs = 0;
    runtime.handlers.set("bump", async (_i, ctx) => {
      runs += 1;
      const c = await ctx.db.get("counters/c");
      await ctx.db.update("counters/c", { n: c.data.n + 1 });
      return c.data.n + 1;
    });
    let interfered = false;
    db.beforeBatch = () => {
      if (!interfered) {
        interfered = true;
        db.put("counters/c", { n: 10 });
      }
    };

    await expect(runner.call(CALLER, "bump", {})).resolves.toMatchObject({ result: 11 });
    expect(runs).toBe(2);
    expect(db.docs.get("counters/c")!.data.n).toBe(11);
    expect(records.at(-1)).toMatchObject({ tool: "bump", ok: true, attempts: 2 });
  });

  it("reports a conflict after the last attempt", async () => {
    const { runner, runtime, db } = setup({ bump: tool("mutation", "bump") });
    db.put("counters/c", { n: 1 });
    runtime.handlers.set("bump", async (_i, ctx) => {
      const c = await ctx.db.get("counters/c");
      await ctx.db.update("counters/c", { n: c.data.n + 1 });
    });
    db.beforeBatch = () => db.put("counters/c", { n: 0 });
    expect((await failure(runner.call(CALLER, "bump", {}))).code).toBe("VERSION_CONFLICT");
    expect(db.batches).toHaveLength(MAX_MUTATION_ATTEMPTS);
  });

  it("checks a mutation's queries when it commits", async () => {
    const { runner, runtime, db } = setup({ claim: tool("mutation", "claim") });
    db.put("seats/s1", { taken: false });
    runtime.handlers.set("claim", async (_i, ctx) => {
      const free = await ctx.db.query({ collection: "seats", where: { taken: false } });
      await ctx.db.update(free.records[0].path, { taken: true });
    });
    let once = false;
    db.beforeBatch = () => {
      if (!once) {
        once = true;
        db.put("seats/s0", { taken: false });
      }
    };
    await runner.call(CALLER, "claim", {});
    const [first, second] = db.batches;
    expect(first!.operations[0]).toMatchObject({ op: "assertQuery", records: [{ path: "seats/s1", version: 1 }] });
    expect(second!.operations[0]).toMatchObject({ op: "assertQuery", records: [{ path: "seats/s0" }, { path: "seats/s1" }] });
    expect(db.docs.get("seats/s0")!.data.taken).toBe(true);
  });

  it("refuses to read what a mutation already wrote", async () => {
    const { runner, runtime, db } = setup({ m: tool("mutation", "m"), q: tool("mutation", "q") });
    db.put("tasks/a", { n: 1 });
    runtime.handlers.set("m", async (_i, ctx) => {
      await ctx.db.update("tasks/a", { n: 2 });
      return ctx.db.get("tasks/a");
    });
    runtime.handlers.set("q", async (_i, ctx) => {
      await ctx.db.create("tasks", { n: 3 });
      return ctx.db.query({ collection: "tasks" });
    });
    expect((await failure(runner.call(CALLER, "m", {}))).message).toContain("after writing it");
    expect((await failure(runner.call(CALLER, "q", {}))).message).toContain("query 'tasks' after writing");
    expect(db.batches).toHaveLength(0);
  });

  it("commits the mutations a mutation calls in its own batch, each operation as the tool that made it", async () => {
    const { runner, runtime, db } = setup({
      order: tool("mutation", "order"),
      reserve: tool("mutation", "reserve", { visibility: "internal" }),
      stock: tool("query", "stock"),
    });
    db.put("items/i", { stock: 3 });
    runtime.handlers.set("stock", async (_i, ctx) => (await ctx.db.get("items/i")).data.stock);
    runtime.handlers.set("reserve", async (_i, ctx) => {
      await ctx.db.update("items/i", { stock: { $inc: -1 } });
    });
    runtime.handlers.set("order", async (_i, ctx) => {
      const left = await ctx.tools.call("stock", {});
      if (left > 0) await ctx.tools.call("reserve", {});
      await ctx.db.create("orders", { item: "items/i" }, { id: "o1" });
      return left;
    });

    await expect(runner.call(CALLER, "order", {})).resolves.toMatchObject({ result: 3 });
    expect(db.batches).toHaveLength(1);
    expect(db.batches[0]!.operations.map((op) => op.op)).toEqual(["assert", "update", "create"]);
    expect(db.batches[0]!.actingTools).toEqual(["stock", "reserve", "order"]);
    expect(db.reads).toEqual([{ toolId: "stock", path: "items/i" }]);
    expect(db.docs.get("items/i")!.data.stock).toBe(2);

    // Internal tools are only for other tools.
    expect((await failure(runner.call(CALLER, "reserve", {}))).code).toBe("NOT_FOUND");
  });

  it("only lets queries call queries, and mutations call queries and mutations", async () => {
    const { runner, runtime } = setup({ q: tool("query", "q"), m: tool("mutation", "m"), a: tool("action", "a") });
    runtime.handlers.set("q", (_i, ctx) => ctx.tools.call("m", {}));
    runtime.handlers.set("m", (_i, ctx) => ctx.tools.call("a", {}));
    runtime.handlers.set("a", async () => "done");
    expect((await failure(runner.call(CALLER, "q", {}))).message).toContain("cannot call the mutation 'm'");
    expect((await failure(runner.call(CALLER, "m", {}))).message).toContain("cannot call the action 'a'");
  });

  it("applies an action's writes at once and lets it call outside APIs as its caller", async () => {
    const { runner, runtime, db, fetched } = setup({ sync: tool("action", "sync"), save: tool("mutation", "save") });
    runtime.handlers.set("save", (input, ctx) => ctx.db.create("events", input, { id: input.id }));
    runtime.handlers.set("sync", async (_i, ctx) => {
      const body = await (await ctx.fetch("https://api.example.com/ping")).text();
      await ctx.db.create("logs", { body }, { id: "l1" });
      await ctx.tools.call("save", { id: "e1" });
      return body;
    });
    await expect(runner.call(CALLER, "sync", {})).resolves.toMatchObject({ result: "pong" });
    expect(fetched).toEqual([{ toolId: "sync", url: "https://api.example.com/ping" }]);
    expect(db.batches.map((b) => b.toolId)).toEqual(["sync", "save"]);
    expect(db.docs.has("logs/l1") && db.docs.has("events/e1")).toBe(true);
  });

  it("never lets a tool write the flamingo: collections or extension namespaces", async () => {
    const { runner, runtime } = setup({ a: tool("action", "a"), m: tool("mutation", "m") });
    runtime.handlers.set("a", (_i, ctx) => ctx.db.create("flamingo:tools", { source: "x" }, { id: "evil" }));
    runtime.handlers.set("m", (_i, ctx) => ctx.db.update("ext:comments/c1", { text: "x" }));
    expect((await failure(runner.call(CALLER, "a", {}))).code).toBe("FORBIDDEN_SCOPE");
    expect((await failure(runner.call(CALLER, "m", {}))).code).toBe("FORBIDDEN_SCOPE");
  });

  it("passes Flamingo errors through unchanged, naming the tool", async () => {
    const { runner, runtime } = setup({ a: tool("action", "a") });
    runtime.handlers.set("a", () => {
      throw new FlamingoError("RULE_DENIED", "Denied.", { details: { path: "x/y" } });
    });
    expect(await failure(runner.call(CALLER, "a", {}))).toMatchObject({ code: "RULE_DENIED", details: { path: "x/y", tool: "a" } });
  });

  it("shows console output only to callers who may see it", async () => {
    const { runner, runtime } = setup({ a: tool("action", "a") }, { showLogs: false });
    runtime.handlers.set("a", (_i, ctx) => {
      ctx.log("secret");
      throw new Error("boom");
    });
    const error = await failure(runner.call(CALLER, "a", {}));
    expect(error.details.logs).toBeUndefined();
    runtime.handlers.set("a", (_i, ctx) => {
      ctx.log("secret");
      return 1;
    });
    await expect(runner.call(CALLER, "a", {})).resolves.toEqual({ result: 1 });
  });

  it("stops a tool's ctx working once the tool returns", async () => {
    const { runner, runtime } = setup({ a: tool("action", "a") });
    let leaked: any;
    runtime.handlers.set("a", (_i, ctx) => {
      leaked = ctx;
      return "ok";
    });
    await runner.call(CALLER, "a", {});
    await expect(leaked.db.get("tasks/a")).rejects.toThrow("already finished");
  });

  it("limits how deep tools call tools", async () => {
    const { runner, runtime } = setup({ loop: tool("action", "loop") });
    runtime.handlers.set("loop", (_i, ctx) => ctx.tools.call("loop", {}));
    expect((await failure(runner.call(CALLER, "loop", {}))).message).toContain("at most 8 deep");
  });

  it("runs tools_run code as an unnamed action, never reusing its module", async () => {
    const { runner, runtime, db } = setup({});
    const code = "return 1;";
    runtime.handlers.set(toolRunModuleSource(code), async (input, ctx) => {
      await ctx.db.create("notes", { by: ctx.auth.tool }, { id: "n1" });
      return input.x;
    });
    await expect(runner.run(CALLER, code, { x: 5 })).resolves.toMatchObject({ result: 5 });
    expect(runtime.loaded[0]!.key).toBeNull();
    expect(db.batches[0]!.toolId).toBeNull();
    expect(db.docs.get("notes/n1")!.data).toEqual({ by: null });
  });

  it("identifies a tool's module by its source and limits", async () => {
    const { runner, runtime } = setup({ a: tool("query", "a"), b: tool("action", "a") });
    runtime.handlers.set("a", async () => 1);
    await runner.call(CALLER, "a", {});
    await runner.call(CALLER, "a", {});
    await runner.call(CALLER, "b", {});
    const [first, second, third] = runtime.loaded;
    expect(first!.key).toMatch(/^[0-9a-f]{64}$/);
    expect(second!.key).toBe(first!.key);
    expect(third!.key).not.toBe(first!.key);
    expect(third!.limits.cpuMs).toBeGreaterThan(first!.limits.cpuMs);
  });

  it("commits nothing when a mutation's result fails its output schema", async () => {
    const { runner, runtime, db } = setup({ bump: tool("mutation", "bump", { output: { type: "object" } }) });
    db.put("counters/c", { n: 1 });
    runtime.handlers.set("bump", async (_i, ctx) => {
      await ctx.db.update("counters/c", { n: { $inc: 1 } });
      return 2;
    });
    expect(await failure(runner.call(CALLER, "bump", {}))).toMatchObject({ code: "INVALID_QUERY" });
    expect(db.batches).toHaveLength(0);
    expect(db.docs.get("counters/c")!.data.n).toBe(1);
  });

  it("stages a mutation's batch all or nothing", async () => {
    const { runner, runtime, db } = setup({ m: tool("mutation", "m") });
    runtime.handlers.set("m", async (_i, ctx) => {
      try {
        await ctx.db.batch([
          { op: "create", collection: "notes", id: "n1", data: {} },
          { op: "create", collection: "flamingo:tools", id: "evil", data: {} },
        ]);
      } catch {
        // The whole batch was refused.
      }
      await ctx.db.create("notes", {}, { id: "n2" });
    });
    await runner.call(CALLER, "m", {});
    expect(db.batches.map((b) => b.operations.map((op) => op.op === "create" && op.id))).toEqual([["n2"]]);
  });

  it("checks the preconditions a mutation asks for, even when it writes nothing", async () => {
    const { runner, runtime, db } = setup({ check: tool("mutation", "check") });
    db.put("docs/d", {});
    db.put("docs/d", {});
    runtime.handlers.set("check", async (input, ctx) => {
      await ctx.db.batch([{ op: "assert", path: "docs/d", version: input.version }]);
      return "ok";
    });
    await expect(runner.call(CALLER, "check", { version: 2 })).resolves.toMatchObject({ result: "ok" });
    expect(db.batches[0]!.operations).toEqual([{ op: "assert", path: "docs/d", version: 2 }]);
    expect((await failure(runner.call(CALLER, "check", { version: 1 }))).code).toBe("VERSION_CONFLICT");
  });

  it("checks the reads of queries that queries called by a mutation call", async () => {
    const { runner, runtime, db } = setup({
      total: tool("mutation", "total"),
      outer: tool("query", "outer"),
      inner: tool("query", "inner"),
    });
    db.put("prices/p", { amount: 7 });
    runtime.handlers.set("inner", async (_i, ctx) => (await ctx.db.get("prices/p")).data.amount);
    runtime.handlers.set("outer", (_i, ctx) => ctx.tools.call("inner", {}));
    runtime.handlers.set("total", async (_i, ctx) => {
      const amount = await ctx.tools.call("outer", {});
      await ctx.db.create("totals", { amount }, { id: "t1" });
    });
    await runner.call(CALLER, "total", {});
    expect(db.batches[0]!.operations[0]).toEqual({ op: "assert", path: "prices/p", version: 1 });
    expect(db.batches[0]!.actingTools).toEqual(["inner", "total"]);
  });

  it("discards what a failed nested mutation staged, even when its caller catches the error", async () => {
    const { runner, runtime, db } = setup({ parent: tool("mutation", "parent"), child: tool("mutation", "child") });
    db.put("accounts/a", { balance: 5 });
    runtime.handlers.set("child", async (_i, ctx) => {
      await ctx.db.update("accounts/a", { balance: 0 });
      throw new Error("child failed");
    });
    runtime.handlers.set("parent", async (_i, ctx) => {
      await ctx.tools.call("child", {}).catch(() => null);
      await ctx.db.create("log", { note: "child skipped" }, { id: "l1" });
    });
    await runner.call(CALLER, "parent", {});
    expect(db.batches[0]!.operations.map((op) => op.op)).toEqual(["create"]);
    expect(db.docs.get("accounts/a")!.data.balance).toBe(5);
  });

  it("checks whether more matches follow a mutation's query page", async () => {
    const { runner, runtime, db } = setup({ finish: tool("mutation", "finish") });
    db.put("items/a", {});
    db.put("items/b", {});
    let runs = 0;
    runtime.handlers.set("finish", async (_i, ctx) => {
      runs += 1;
      const page = await ctx.db.query({ collection: "items", limit: 2 });
      if (page.nextCursor === null) await ctx.db.create("flags", { done: true }, { id: "f1" });
    });
    let once = false;
    db.beforeBatch = () => {
      if (!once) {
        once = true;
        db.put("items/c", {});
      }
    };
    await runner.call(CALLER, "finish", {});
    expect(db.batches[0]!.operations[0]).toMatchObject({ op: "assertQuery", nextCursor: null });
    // The append after the page made more follow: the stale flag never committed, and the rerun saw it.
    expect(runs).toBe(2);
    expect(db.docs.has("flags/f1")).toBe(false);
  });

  it("keeps what a mutation staged while a nested call it started was failing", async () => {
    const { runner, runtime, db } = setup({ parent: tool("mutation", "parent"), q: tool("query", "q") });
    const gate = deferred();
    runtime.handlers.set("q", async () => {
      await gate.promise;
      throw new Error("query failed");
    });
    runtime.handlers.set("parent", async (_i, ctx) => {
      const pending = ctx.tools.call("q", {}).catch(() => "caught");
      await ctx.db.create("notes", {}, { id: "n1" });
      gate.resolve();
      return pending;
    });
    await expect(runner.call(CALLER, "parent", {})).resolves.toMatchObject({ result: "caught" });
    expect(db.batches.map((b) => b.operations.map((op) => op.op))).toEqual([["create"]]);
    expect(db.docs.has("notes/n1")).toBe(true);
  });

  it("refuses writes from calls still running inside a nested call that failed", async () => {
    const { runner, runtime, db } = setup({
      parent: tool("mutation", "parent"),
      child: tool("mutation", "child"),
      grandchild: tool("mutation", "grandchild"),
    });
    const started = deferred();
    const childFailed = deferred();
    const attempted = deferred<unknown>();
    runtime.handlers.set("grandchild", async (_i, ctx) => {
      started.resolve();
      await childFailed.promise;
      attempted.resolve(await ctx.db.create("notes", {}, { id: "late" }).then(() => null, (err: unknown) => err));
    });
    runtime.handlers.set("child", async (_i, ctx) => {
      void ctx.tools.call("grandchild", {}).catch(() => null);
      await started.promise;
      throw new Error("child failed");
    });
    runtime.handlers.set("parent", async (_i, ctx) => {
      await ctx.tools.call("child", {}).catch(() => null);
      childFailed.resolve();
      const lateError = await attempted.promise;
      await ctx.db.create("notes", {}, { id: "own" });
      return (lateError as FlamingoError).message;
    });
    const res = await runner.call(CALLER, "parent", {});
    expect(res.result).toContain("part of a tool call that failed");
    expect(db.batches.map((b) => b.operations.map((op) => op.op === "create" && op.id))).toEqual([["own"]]);
  });

  it("commits nothing when a mutation returns while a tool it called is still running", async () => {
    const { runner, runtime, db } = setup({ parent: tool("mutation", "parent"), late: tool("mutation", "late") });
    const parentDone = deferred();
    const attempted = deferred<unknown>();
    runtime.handlers.set("late", async (_i, ctx) => {
      await parentDone.promise;
      attempted.resolve(await ctx.db.create("notes", {}, { id: "late" }).then(() => null, (err: unknown) => err));
    });
    runtime.handlers.set("parent", async (_i, ctx) => {
      void ctx.tools.call("late", {}).catch(() => null);
      await ctx.db.create("notes", {}, { id: "own" });
    });
    const refused = await failure(runner.call(CALLER, "parent", {}));
    expect(refused).toMatchObject({ code: "INVALID_QUERY" });
    expect(refused.message).toContain("still running");
    parentDone.resolve();
    expect(((await attempted.promise) as FlamingoError).message).toContain("after its mutation finished");
    expect(db.batches).toHaveLength(0);
  });

  it("never commits half of a sibling still running when Promise.all rejects", async () => {
    const { runner, runtime, db } = setup({
      parent: tool("mutation", "parent"),
      fails: tool("mutation", "fails"),
      transfer: tool("mutation", "transfer"),
    });
    db.put("accounts/a", { balance: 10 });
    db.put("accounts/b", { balance: 0 });
    const debited = deferred();
    const released = deferred();
    const credited = deferred<unknown>();
    runtime.handlers.set("fails", async () => {
      await debited.promise;
      throw new Error("sibling failed");
    });
    runtime.handlers.set("transfer", async (_i, ctx) => {
      await ctx.db.update("accounts/a", { balance: { $inc: -5 } });
      debited.resolve();
      // Still running (debit staged, credit not yet) until the parent's call has settled.
      await released.promise;
      credited.resolve(await ctx.db.update("accounts/b", { balance: { $inc: 5 } }).then(() => null, (err: unknown) => err));
    });
    runtime.handlers.set("parent", async (_i, ctx) => {
      await Promise.all([ctx.tools.call("fails", {}), ctx.tools.call("transfer", {})]).catch(() => null);
    });
    expect((await failure(runner.call(CALLER, "parent", {}))).message).toContain("still running");
    released.resolve();
    expect(((await credited.promise) as FlamingoError).message).toContain("after its mutation finished");
    expect(db.batches).toHaveLength(0);
    expect(db.docs.get("accounts/a")!.data.balance).toBe(10);
  });
});

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
