import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  createId,
  doNames,
  toFlamingoError,
  type AuthContext,
  type BatchOperation,
  type FlamingoError,
  type LogsQueryResponse,
  type RecordEnvelope,
} from "@flamingo/protocol";
import { buildFlamingoBackend } from "../src/backend.ts";
import { DatabaseCapability, SiteDatabaseCapability } from "../src/rpc-gateway.ts";

const ORIGIN = "https://flamingo.test";

async function setup(label: string) {
  const orgId = createId("org");
  const ownerId = createId("user");
  const memberId = createId("user");
  const orgStub = env.ORG_DO.getByName(doNames.org(orgId));
  await orgStub.initOrg({ orgId, name: `Org ${label}`, opsLimit: 100_000 });
  for (const principalId of [ownerId, memberId]) {
    await env.MEMBER_DO.getByName(doNames.member(orgId, principalId)).upsertMember({
      orgId,
      principalId,
      principalType: "user",
      roles: ["member"],
      dbGrants: ["*"],
    });
  }
  const { id: databaseId } = await orgStub.createDatabase({ name: `tools-${label}`, ownerId });
  const authFor = (uid: string, scopes: string[]): AuthContext => ({
    orgId,
    principalType: "user",
    uid,
    issuer: null,
    member: { id: `mem_${orgId}:${uid}`, roles: ["member"], dbGrants: ["*"] },
    dbRoles: [],
    agent: null,
    session: null,
    claims: { name: uid === ownerId ? "Owner" : "Member" },
    scopes,
  });
  return {
    orgId,
    databaseId,
    dbStub: env.DATABASE_DO.getByName(doNames.database(orgId, databaseId)),
    backend: buildFlamingoBackend(env, ORIGIN),
    owner: authFor(ownerId, ["*"]),
    member: authFor(memberId, ["data:read", "data:write"]),
    reader: authFor(memberId, ["data:read"]),
  };
}

/** A document as `auth` reads it (Workers RPC stub types cannot express document data). */
async function readDoc(t: Awaited<ReturnType<typeof setup>>, path: string): Promise<RecordEnvelope | null> {
  return (await t.dbStub.getRecord(t.owner, path)) as unknown as RecordEnvelope | null;
}

async function batch(t: Awaited<ReturnType<typeof setup>>, auth: AuthContext, operations: BatchOperation[]) {
  return (await t.dbStub.batch(auth, operations)) as unknown as { results: unknown[] };
}

async function failure(promise: Promise<unknown>): Promise<FlamingoError> {
  try {
    await promise;
  } catch (err) {
    return toFlamingoError(err);
  }
  throw new Error("expected the call to fail");
}

const COUNT_OPEN = `
export default async (input, ctx) => {
  const { records } = await ctx.db.query({ collection: "tasks", where: { status: input.status } });
  console.log("counted", records.length, "for", ctx.auth.name, "in", ctx.auth.tool);
  return { count: records.length };
};
`;

const VOTE = `
export default async (input, ctx) => {
  const poll = await ctx.db.get("polls/" + input.poll);
  if (!poll) throw new Error("no such poll");
  if (poll.data.voters.includes(ctx.auth.uid)) throw new Error("already voted");
  await ctx.db.update(poll.path, { votes: { $inc: 1 }, voters: { $addUnique: [ctx.auth.uid] } });
  return { votes: poll.data.votes + 1 };
};
`;

describe("database tools (flamingo:tools)", () => {
  it("installs only valid tools whose source loads, and only for owners and developers", async () => {
    const t = await setup("install");
    const tool = { description: "Count tasks by status.", kind: "query" as const, source: COUNT_OPEN };

    expect(await failure(t.backend.toolsInstall(t.member, { databaseId: t.databaseId, name: "count", tool }))).toMatchObject({
      code: "FORBIDDEN_SCOPE",
      message: "Only a database owner/developer can install tools (flamingo:tools).",
    });
    const broken = await failure(
      t.backend.toolsInstall(t.owner, { databaseId: t.databaseId, name: "count", tool: { ...tool, source: "export default async (input, ctx) => {" } }),
    );
    expect(broken.code).toBe("INVALID_QUERY");
    expect(broken.message).toContain("Tool 'count' does not load");
    const noDefault = await failure(
      t.backend.toolsInstall(t.owner, { databaseId: t.databaseId, name: "count", tool: { ...tool, source: "export const x = 1;" } }),
    );
    expect(noDefault.message).toContain("must export a default function");
    // Writing the collection directly is validated the same way.
    expect(await failure(t.dbStub.createRecord(t.owner, "flamingo:tools", { kind: "query" }, { id: "raw" }))).toMatchObject({
      code: "INVALID_QUERY",
    });

    await expect(t.backend.toolsInstall(t.owner, { databaseId: t.databaseId, name: "count", tool })).resolves.toMatchObject({
      name: "count",
      path: "flamingo:tools/count",
      version: 1,
    });
    // Replacing a definition drops the fields the new one omits.
    await t.backend.toolsInstall(t.owner, {
      databaseId: t.databaseId,
      name: "count",
      tool: { ...tool, output: { type: "object" } },
    });
    await t.backend.toolsInstall(t.owner, { databaseId: t.databaseId, name: "count", tool });
    expect(await t.backend.toolsGet(t.owner, { databaseId: t.databaseId, name: "count" })).toMatchObject({
      version: 3,
      tool: { description: tool.description, kind: "query", source: COUNT_OPEN, input: { type: "object" }, visibility: "public" },
    });
    expect(((await t.backend.toolsGet(t.owner, { databaseId: t.databaseId, name: "count" })) as { tool: object }).tool).not.toHaveProperty("output");

    const audit = await t.backend.databaseAuditLog(t.owner, { databaseId: t.databaseId, resourceType: "tool" });
    expect(audit.entries.map((e) => e.action)).toEqual(["tools.install", "tools.install", "tools.install"]);

    // Security Rules refuse a member first (only owners and developers may delete tools at all).
    expect(await failure(t.backend.toolsRemove(t.member, { databaseId: t.databaseId, name: "count" }))).toMatchObject({
      code: "RULE_DENIED",
    });
    await expect(t.backend.toolsRemove(t.owner, { databaseId: t.databaseId, name: "count" })).resolves.toEqual({
      deleted: true,
      path: "flamingo:tools/count",
    });
  });

  it("runs a query tool in its own isolate, and logs its console output", async () => {
    const t = await setup("query");
    await t.backend.recordsMutate(t.owner, {
      databaseId: t.databaseId,
      operations: [
        { op: "create", collection: "tasks", id: "a", data: { status: "open" } },
        { op: "create", collection: "tasks", id: "b", data: { status: "done" } },
        { op: "create", collection: "tasks", id: "c", data: { status: "open" } },
      ],
    });
    await t.backend.toolsInstall(t.owner, {
      databaseId: t.databaseId,
      name: "count",
      tool: {
        description: "Count tasks by status.",
        kind: "query",
        input: { type: "object", properties: { status: { type: "string" } }, required: ["status"] },
        source: COUNT_OPEN,
      },
    });

    await expect(t.backend.toolsList(t.owner, { databaseId: t.databaseId })).resolves.toEqual({
      tools: [
        {
          name: "count",
          description: "Count tasks by status.",
          kind: "query",
          visibility: "public",
          input: { type: "object", properties: { status: { type: "string" } }, required: ["status"] },
        },
      ],
    });
    await expect(t.backend.toolsCall(t.owner, { databaseId: t.databaseId, name: "count", input: { status: "open" } })).resolves.toEqual({
      result: { count: 2 },
      logs: [{ level: "info", message: "counted 2 for Owner in count" }],
    });
    expect(await failure(t.backend.toolsCall(t.owner, { databaseId: t.databaseId, name: "count", input: {} }))).toMatchObject({
      code: "INVALID_QUERY",
      details: { tool: "count" },
    });
    expect(await failure(t.backend.toolsCall(t.owner, { databaseId: t.databaseId, name: "nope", input: {} }))).toMatchObject({
      code: "NOT_FOUND",
    });

    const logs = (await t.backend.logsQuery(t.owner, { databaseId: t.databaseId, sources: ["tool"] })) as LogsQueryResponse;
    // Newest first: the refused input is a failed run too.
    expect(logs.entries.map((e) => [e.source, e.route, e.level, e.message])).toEqual([
      ["tool", "count", "error", "count failed: Invalid input for tool 'count': status: Invalid input: expected string, received undefined."],
      ["tool", "count", "info", "counted 2 for Owner in count"],
    ]);
  });

  it("lets Security Rules grant writes only through a tool, and decide who may call it", async () => {
    const t = await setup("rules");
    await t.dbStub.rulesApply(t.owner, {
      rules: `
match /flamingo:tools/{tool} {
  allow invoke: if request.auth != null && tool == "vote";
}
match /polls/{poll} {
  allow read: if request.auth != null;
  allow update: if request.auth.token.flamingo.tool == "vote";
}
`,
    });
    await t.dbStub.createRecord(t.owner, "polls", { votes: 0, voters: [] }, { id: "p1" });
    await t.backend.toolsInstall(t.owner, {
      databaseId: t.databaseId,
      name: "vote",
      tool: { description: "Vote once in a poll.", kind: "mutation", source: VOTE },
    });
    await t.backend.toolsInstall(t.owner, {
      databaseId: t.databaseId,
      name: "reset",
      tool: { description: "Reset a poll.", kind: "mutation", source: "export default async (input, ctx) => ctx.db.update('polls/p1', { votes: 0 });" },
    });

    // Members cannot write polls themselves, nor call tools `allow invoke` does not admit…
    expect(await failure(t.dbStub.updateRecord(t.member, "polls/p1", { votes: 100 }))).toMatchObject({ code: "RULE_DENIED" });
    expect(await failure(t.backend.toolsCall(t.member, { databaseId: t.databaseId, name: "reset", input: {} }))).toMatchObject({
      code: "RULE_DENIED",
    });
    await expect(t.backend.toolsList(t.member, { databaseId: t.databaseId })).resolves.toMatchObject({ tools: [{ name: "vote" }] });

    // …but may vote through the tool, once, without seeing its console output.
    await expect(t.backend.toolsCall(t.member, { databaseId: t.databaseId, name: "vote", input: { poll: "p1" } })).resolves.toEqual({
      result: { votes: 1 },
    });
    const again = await failure(t.backend.toolsCall(t.member, { databaseId: t.databaseId, name: "vote", input: { poll: "p1" } }));
    expect(again).toMatchObject({ code: "TOOL_ERROR", details: { tool: "vote", error: "Error" } });
    expect(again.message).toContain("already voted");
    expect(again.details.logs).toBeUndefined();
    const poll = (await readDoc(t, "polls/p1"))!;
    expect(poll.data).toEqual({ votes: 1, voters: [t.member.uid] });

    // A mutation writes, so a read-only credential may not call it.
    expect(await failure(t.backend.toolsCall(t.reader, { databaseId: t.databaseId, name: "vote", input: { poll: "p1" } }))).toMatchObject({
      code: "FORBIDDEN_SCOPE",
      details: { requiredScope: "data:write" },
    });
  });

  it("checks batch preconditions before any write, as the caller", async () => {
    const t = await setup("asserts");
    await t.dbStub.rulesApply(t.owner, {
      rules: `
match /seats/{seat} {
  allow read, write: if request.auth != null;
}
match /orders/{order} {
  allow read, write: if request.auth != null;
}
match /private/{doc} {
  allow write: if request.auth != null;
}
`,
    });
    const seat = (await t.dbStub.createRecord(t.member, "seats", { taken: false }, { id: "s1" })) as unknown as RecordEnvelope;
    const page = [{ path: "seats/s1", version: seat.version }];
    const query = { collection: "seats", collectionGroup: false, where: { taken: false }, limit: 10, explain: false };

    const res = await batch(t, t.member, [
      { op: "assert", path: "seats/s1", version: 1 },
      { op: "assertQuery", query, records: page },
      { op: "assert", path: "orders/o1", version: null },
      { op: "create", collection: "orders", id: "o1", data: { seat: "seats/s1" } },
      { op: "update", path: "seats/s1", data: { taken: true } },
    ]);
    expect(res.results.slice(0, 3)).toEqual([
      { asserted: true, path: "seats/s1" },
      { asserted: true, collection: "seats" },
      { asserted: true, path: "orders/o1" },
    ]);
    expect(res.results[3]).toMatchObject({ path: "orders/o1" });

    // The same preconditions now fail, and nothing in the batch is written.
    const stale = await failure(
      batch(t, t.member, [
        { op: "assert", path: "seats/s1", version: 1 },
        { op: "create", collection: "orders", id: "o2", data: {} },
      ]),
    );
    expect(stale).toMatchObject({ code: "VERSION_CONFLICT", details: { path: "seats/s1", expectedVersion: 1, actualVersion: 2 } });
    const changed = await failure(
      batch(t, t.member, [{ op: "assertQuery", query, records: page }, { op: "create", collection: "orders", id: "o2", data: {} }]),
    );
    expect(changed).toMatchObject({ code: "VERSION_CONFLICT", details: { collection: "seats" } });
    expect(await readDoc(t, "orders/o2")).toBeNull();

    // With `nextCursor`, whether more matches follow the page is checked too.
    await t.dbStub.createRecord(t.member, "seats", { taken: false }, { id: "s2" });
    const firstPage = { ...query, where: { taken: false }, limit: 1 };
    const s2 = (await readDoc(t, "seats/s2"))!;
    await batch(t, t.member, [{ op: "assertQuery", query: firstPage, records: [{ path: "seats/s2", version: s2.version }], nextCursor: null }]);
    await t.dbStub.createRecord(t.member, "seats", { taken: false }, { id: "s3" });
    expect(
      await failure(
        batch(t, t.member, [{ op: "assertQuery", query: firstPage, records: [{ path: "seats/s2", version: s2.version }], nextCursor: null }]),
      ),
    ).toMatchObject({ code: "VERSION_CONFLICT", details: { collection: "seats" } });

    // A precondition reads: the caller must be allowed to read what it checks.
    await t.dbStub.createRecord(t.member, "private", { x: 1 }, { id: "d1" });
    expect(await failure(batch(t, t.member, [{ op: "assert", path: "private/d1", version: 1 }]))).toMatchObject({
      code: "RULE_DENIED",
    });
  });

  it("runs tools_run code as its caller, never reaching the network on its own", async () => {
    const t = await setup("run");
    const res = await t.backend.toolsRun(t.owner, {
      databaseId: t.databaseId,
      code: `
        await ctx.db.create("notes", { text: input.text }, { id: "n1" });
        const note = await ctx.db.get("notes/n1");
        let blocked;
        try { await fetch("https://example.com/"); } catch (err) { blocked = err.code ?? err.message; }
        console.warn("tool is", String(ctx.auth.tool));
        return { text: note.data.text, blocked };
      `,
      input: { text: "hi" },
    });
    expect(res.result).toEqual({ text: "hi", blocked: "NOT_FOUND" });
    expect(res.logs).toEqual([{ level: "warn", message: "tool is null" }]);
    expect((await readDoc(t, "notes/n1"))!.data).toEqual({ text: "hi" });

    expect(await failure(t.backend.toolsRun(t.reader, { databaseId: t.databaseId, code: "return 1;", input: {} }))).toMatchObject({
      code: "FORBIDDEN_SCOPE",
    });
    // Tools never write the flamingo: collections, even for their owner.
    const evil = await failure(
      t.backend.toolsRun(t.owner, {
        databaseId: t.databaseId,
        code: `return ctx.db.create("flamingo:tools", { description: "x", kind: "query", source: "export default () => 1" }, { id: "evil" });`,
        input: {},
      }),
    );
    expect(evil).toMatchObject({ code: "FORBIDDEN_SCOPE", details: { tool: "tools_run" } });
  });

  it("lets actions call installed outside APIs as their caller", async () => {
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
      await t.backend.apisInstall(t.owner, {
        databaseId: t.databaseId,
        id: "weather",
        api: {
          name: "Weather",
          hosts: ["api.example.com"],
          paths: ["/"],
          methods: ["GET"],
          auth: { type: "headers", headers: { Authorization: { $secret: "Bearer secret-weather-key" } }, query: {} },
        } as never,
      });
      await t.backend.toolsInstall(t.owner, {
        databaseId: t.databaseId,
        name: "forecast",
        tool: {
          description: "Fetch and store today's temperature.",
          kind: "action",
          source: `export default async (input, ctx) => {
            const { temp } = await (await fetch("https://api.example.com/today")).json();
            await ctx.db.create("readings", { temp }, { id: "today" });
            return temp;
          };`,
        },
      });
      await expect(t.backend.toolsCall(t.owner, { databaseId: t.databaseId, name: "forecast", input: {} })).resolves.toMatchObject({
        result: 21,
      });
      expect(upstream).toEqual([{ url: "https://api.example.com/today", authorization: "Bearer secret-weather-key" }]);
      expect((await readDoc(t, "readings/today"))!.data).toEqual({ temp: 21 });

      // A mutation may not call outside APIs (it may run more than once).
      await t.backend.toolsInstall(t.owner, {
        databaseId: t.databaseId,
        name: "sneaky",
        tool: { description: "Try the network.", kind: "mutation", source: `export default () => fetch("https://api.example.com/today");` },
      });
      expect(await failure(t.backend.toolsCall(t.owner, { databaseId: t.databaseId, name: "sneaky", input: {} }))).toMatchObject({
        code: "FORBIDDEN_SCOPE",
      });
      expect(upstream).toHaveLength(1);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("serves tools to RPC clients and hosted pages, as their caller", async () => {
    const t = await setup("rpc");
    await t.backend.toolsInstall(t.owner, {
      databaseId: t.databaseId,
      name: "hello",
      tool: { description: "Greet.", kind: "query", source: "export default async (input, ctx) => `hello ${input.to}, from ${ctx.auth.name}`;" },
    });
    const rpc = new DatabaseCapability(env, t.owner, t.databaseId, ORIGIN);
    await expect(rpc.listTools()).resolves.toMatchObject([{ name: "hello", kind: "query" }]);
    await expect(rpc.callTool("hello", { to: "you" })).resolves.toEqual({ result: "hello you, from Owner", logs: [] });

    const site = new SiteDatabaseCapability(env, t.member, t.databaseId, ORIGIN);
    // `allow invoke` admits only owners and developers by default.
    expect(toFlamingoError(await site.callTool("hello", { to: "you" }).catch((e: unknown) => e))).toMatchObject({ code: "RULE_DENIED" });
    await expect(site.listTools()).resolves.toEqual([]);
  });
});
