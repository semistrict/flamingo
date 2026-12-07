import { env } from "./env.ts";
import { describe, expect, it } from "vitest";
import {
  createId,
  ENV_TYPES,
  doNames,
  toFlamingoError,
  type AuthContext,
  type FlamingoError,
  type LogsQueryResponse,
  type RecordEnvelope,
} from "@flamingo/protocol";
import { buildFlamingoBackend } from "../src/backend.ts";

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
  const { id: databaseId } = await orgStub.createDatabase({ name: `code-${label}`, ownerId });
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
  const dbStub = env.DATABASE_DO.getByName(doNames.database(orgId, databaseId));
  return {
    databaseId,
    dbStub,
    backend: buildFlamingoBackend(env, ORIGIN),
    owner: authFor(ownerId, ["*"]),
    member: authFor(memberId, ["data:read", "data:write"]),
    reader: authFor(memberId, ["data:read"]),
    readDoc: async (path: string) => (await dbStub.getRecord(authFor(ownerId, ["*"]), path)) as unknown as RecordEnvelope | null,
  };
}

async function failure(promise: Promise<unknown>): Promise<FlamingoError> {
  try {
    await promise;
  } catch (err) {
    return toFlamingoError(err);
  }
  throw new Error("expected the call to fail");
}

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

describe("code_execute and stored bindings (flamingo:bindings)", () => {
  it("installs only valid bindings whose module loads as a class with methods, and only for owners and developers", async () => {
    const t = await setup("install");
    const binding = { description: "Votes in polls.", source: VOTES };
    expect(await failure(t.backend.bindingsInstall(t.member, { databaseId: t.databaseId, name: "Votes", binding }))).toMatchObject({
      code: "FORBIDDEN_SCOPE",
      message: "Only a database owner/developer can install bindings (flamingo:bindings).",
    });
    const notClass = await failure(
      t.backend.bindingsInstall(t.owner, { databaseId: t.databaseId, name: "Votes", binding: { ...binding, source: "export default async () => 1;" } }),
    );
    expect(notClass.message).toContain("must export a class");
    const noMethods = await failure(
      t.backend.bindingsInstall(t.owner, { databaseId: t.databaseId, name: "Votes", binding: { ...binding, source: "export default class {}" } }),
    );
    expect(noMethods.message).toContain("at least one method");
    expect((await failure(t.backend.bindingsInstall(t.owner, { databaseId: t.databaseId, name: "DB", binding }))).code).toBe("INVALID_QUERY");

    await expect(t.backend.bindingsInstall(t.owner, { databaseId: t.databaseId, name: "Votes", binding })).resolves.toMatchObject({
      name: "Votes",
      version: 1,
    });
    await expect(t.backend.codeDescribe(t.owner, { databaseId: t.databaseId })).resolves.toEqual([
      expect.objectContaining({ name: "CALLER", kind: "caller" }),
      { name: "Votes", kind: "binding", description: "Votes in polls.", methods: ["cast", "tally"] },
    ]);
    const audit = await t.backend.databaseAuditLog(t.owner, { databaseId: t.databaseId, resourceType: "binding" });
    expect(audit.entries.map((e) => e.action)).toEqual(["bindings.install"]);
    await expect(t.backend.bindingsRemove(t.owner, { databaseId: t.databaseId, name: "Votes" })).resolves.toEqual({
      deleted: true,
      path: "flamingo:bindings/Votes",
    });
  });

  it("gives code only the caller and the stored bindings: data and outside APIs only through bindings", async () => {
    const t = await setup("execute");
    await t.backend.recordsMutate(t.owner, {
      databaseId: t.databaseId,
      operations: [
        { op: "create", collection: "tasks", id: "a", data: { status: "open" } },
        { op: "create", collection: "tasks", id: "b", data: { status: "done" } },
      ],
    });
    await t.backend.bindingsInstall(t.owner, {
      databaseId: t.databaseId,
      name: "Reports",
      binding: {
        description: "Open-task reports.",
        source: `export default class {
          async openTasks() {
            const { records } = await this.env.DB.query({ collection: "tasks", where: { status: "open" } });
            await this.env.DB.create("reports", { open: records.length }, { id: "r1" });
            return records.length;
          }
        }`,
      },
    });
    const res = await t.backend.codeExecute(t.owner, {
      databaseId: t.databaseId,
      code: `export default async function (env) {
        const open = await env.Reports.openTasks();
        let blocked;
        try { await fetch("https://example.com/"); } catch (err) { blocked = err.message; }
        console.log("open", open);
        return { open, blocked, keys: Object.keys(env).sort(), db: typeof env.DB, me: env.CALLER.name };
      }`,
    });
    expect(res).toEqual({
      result: { open: 1, blocked: expect.stringContaining("no network"), keys: ["CALLER", "Reports"], db: "undefined", me: "Owner" },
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

  it("puts the bindings a caller may use in env, running as the caller with the binding stamped for Security Rules", async () => {
    const t = await setup("bindings");
    await t.dbStub.rulesApply(t.owner, {
      rules: `
match /flamingo:bindings/{binding} {
  allow invoke: if request.auth != null && binding == "Votes";
}
match /polls/{poll} {
  allow read: if request.auth != null;
  allow update: if request.auth.token.flamingo.binding == "Votes";
}
`,
    });
    await t.dbStub.createRecord(t.owner, "polls", { votes: 0, voters: [] }, { id: "p1" });
    await t.backend.bindingsInstall(t.owner, { databaseId: t.databaseId, name: "Votes", binding: { description: "Votes in polls.", source: VOTES } });
    await t.backend.bindingsInstall(t.owner, {
      databaseId: t.databaseId,
      name: "Admin",
      binding: { description: "Resets polls.", source: "export default class { async reset() { await this.env.DB.update('polls/p1', { votes: 0 }); } }" },
    });

    // Members cannot write polls themselves…
    expect(await failure(t.dbStub.updateRecord(t.member, "polls/p1", { votes: 100 }))).toMatchObject({ code: "RULE_DENIED" });
    // …and see only the bindings `allow invoke` admits them to…
    await expect(t.backend.codeDescribe(t.member, { databaseId: t.databaseId })).resolves.toMatchObject([{ name: "CALLER" }, { name: "Votes" }]);
    // …but can vote through the binding, from code.
    const res = await t.backend.codeExecute(t.member, {
      databaseId: t.databaseId,
      code: `export default async function (env) {
        const after = await env.Votes.cast("p1");
        let again;
        try { await env.Votes.cast("p1"); } catch (err) { again = err.message; }
        return { after, again, admin: typeof env.Admin, tally: await env.Votes.tally("p1") };
      }`,
    });
    expect(res.result).toEqual({ after: 1, again: expect.stringContaining("already voted"), admin: "undefined", tally: 1 });
    // The binding's console output goes to the log, not to the member.
    expect(res.logs).toEqual([]);
    expect((await t.readDoc("polls/p1"))!.data).toEqual({ votes: 1, voters: [t.member.uid] });

    // A read-only credential reads through env, but cannot write, even through a binding.
    await t.dbStub.createRecord(t.owner, "polls", { votes: 0, voters: [] }, { id: "p2" });
    expect(
      await failure(t.backend.codeExecute(t.reader, { databaseId: t.databaseId, code: `export default (env) => env.Votes.cast("p2")` })),
    ).toMatchObject({ code: "FORBIDDEN_SCOPE", details: { binding: "Votes", method: "cast" } });
    await expect(
      t.backend.codeExecute(t.reader, { databaseId: t.databaseId, code: `export default (env) => env.Votes.tally("p1")` }),
    ).resolves.toMatchObject({ result: 1 });
  });

  it("describes env entries: DB's types, and a binding's types and source", async () => {
    const t = await setup("describe");
    await t.backend.bindingsInstall(t.owner, {
      databaseId: t.databaseId,
      name: "Greeter",
      binding: {
        description: "Greets people.",
        source: "export default class { async hello(name) { return 'hello ' + name; } }",
        types: "interface Greeter { hello(name: string): Promise<string> }",
      },
    });
    await expect(t.backend.codeDescribe(t.owner, { databaseId: t.databaseId, name: "DB" })).resolves.toMatchObject({
      types: ENV_TYPES,
      description: expect.stringContaining("Only inside stored bindings"),
    });
    await expect(t.backend.codeDescribe(t.owner, { databaseId: t.databaseId, name: "Greeter" })).resolves.toEqual({
      name: "Greeter",
      kind: "binding",
      description: "Greets people.",
      methods: ["hello"],
      types: "interface Greeter { hello(name: string): Promise<string> }",
      source: "export default class { async hello(name) { return 'hello ' + name; } }",
    });
    expect(await failure(t.backend.codeDescribe(t.owner, { databaseId: t.databaseId, name: "Nope" }))).toMatchObject({ code: "NOT_FOUND" });
  });

  it("lets code and bindings call installed outside APIs with fetch, as the caller", async () => {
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
      await t.backend.bindingsInstall(t.owner, {
        databaseId: t.databaseId,
        name: "Weather",
        binding: {
          description: "Today's weather.",
          source: `export default class {
            async today() {
              const { temp } = await (await fetch("https://api.example.com/today")).json();
              await this.env.DB.create("readings", { temp }, { id: "today" });
              return temp;
            }
          }`,
        },
      });
      await expect(
        t.backend.codeExecute(t.owner, { databaseId: t.databaseId, code: `export default (env) => env.Weather.today()` }),
      ).resolves.toMatchObject({ result: 21 });
      // Agent code itself has no network, even to an installed API.
      expect(
        (await failure(t.backend.codeExecute(t.owner, { databaseId: t.databaseId, code: `export default () => fetch("https://api.example.com/today")` })))
          .message,
      ).toContain("no network");
      expect(upstream).toEqual([{ url: "https://api.example.com/today", authorization: "Bearer secret-weather-key" }]);
      expect((await t.readDoc("readings/today"))!.data).toEqual({ temp: 21 });
      // Outside APIs need a credential that writes, even through a binding.
      expect(
        await failure(
          t.backend.codeExecute({ ...t.owner, scopes: ["data:read"] }, { databaseId: t.databaseId, code: `export default (env) => env.Weather.today()` }),
        ),
      ).toMatchObject({ code: "FORBIDDEN_SCOPE", details: { binding: "Weather" } });
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
