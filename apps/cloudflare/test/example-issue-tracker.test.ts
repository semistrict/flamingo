import { describe, expect, it } from "vitest";
import { newMessagePortRpcSession, type RpcTarget } from "capnweb";
import { FlamingoClient, type EnvConnection, type FlamingoTransport } from "@flamingo/client";
import {
  MAX_BATCH_OPS,
  parseJsonc,
  QueryRequestSchema,
  type AuthContext,
  type BatchOperation,
  type DatabaseProjectManifest,
  type DatabaseRpcApi,
  type ProjectSeedDocument,
} from "@flamingo/protocol";
import { SiteDatabaseCapability } from "../src/rpc-gateway.ts";
import { env } from "./env.ts";
import MANIFEST from "../../../examples/issue-tracker/flamingo.jsonc?raw";
import RULES from "../../../examples/issue-tracker/flamingo.rules?raw";
import SEED from "../../../examples/issue-tracker/seed.jsonc?raw";
import TRACKER_SOURCE from "../../../examples/issue-tracker/bindings/tracker.ts?raw";
import { failure, setup } from "./code-setup.ts";

/** examples/issue-tracker as `flamingo sync --create --seed` would install it, with Maya leading and Devon a member. */
async function issueTracker() {
  const t = await setup("issue-tracker", { owner: "Maya Chen", member: "Devon Patel" });
  const manifest = parseJsonc<DatabaseProjectManifest>(MANIFEST);
  await t.dbStub.rulesApply(t.owner, {
    rules: RULES,
    indexes: manifest.indexes ?? [],
    indexedFields: manifest.indexedFields ?? [],
    fullTextFields: manifest.fullTextFields ?? [],
  });
  const { documents } = parseJsonc<{ documents: ProjectSeedDocument[] }>(SEED);
  const operations: BatchOperation[] = documents.map((d) => ({ op: "create", collection: d.collection, id: d.id, data: d.data }));
  for (let i = 0; i < operations.length; i += MAX_BATCH_OPS) {
    await t.backend.recordsMutate(t.owner, { databaseId: t.databaseId, operations: operations.slice(i, i + MAX_BATCH_OPS) });
  }
  const installed = await t.backend.bindingsInstall(t.owner, {
    databaseId: t.databaseId,
    name: "TRACKER",
    binding: { description: manifest.bindings!.TRACKER!.description, source: TRACKER_SOURCE },
  });
  // Every member agents call is annotated, so its declarations say exactly what it does.
  expect(installed).not.toHaveProperty("typeWarnings");
  const run = (auth: typeof t.owner, code: string) => t.backend.codeExecute(auth, { databaseId: t.databaseId, code });
  /** `db.env()` in the hosted page, as `viewer`: the page's capability, served over Cap'n Web as its shell does. */
  const pageEnv = async (viewer: AuthContext) => {
    const channel = new MessageChannel();
    newMessagePortRpcSession(channel.port1, new SiteDatabaseCapability(env, viewer, t.databaseId, "https://flamingo.test") as unknown as RpcTarget);
    const db = newMessagePortRpcSession<DatabaseRpcApi>(channel.port2);
    const transport = {
      withDatabase: () => Promise.reject(new Error("unused")),
      openDatabase: async (): Promise<EnvConnection> => ({ db: db as unknown as EnvConnection["db"], close: () => db[Symbol.dispose]() }),
    } as unknown as FlamingoTransport;
    return new FlamingoClient(transport).env<{ TRACKER: any }>();
  };
  return { ...t, run, pageEnv };
}

describe("examples/issue-tracker: people (the page) and agents work the tracker through env.TRACKER's objects", () => {
  it("shows members' agents the TRACKER binding, with the declarations its TypeScript makes", async () => {
    const t = await issueTracker();
    await expect(t.backend.codeDescribe(t.member, { databaseId: t.databaseId })).resolves.toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "TRACKER", kind: "binding", methods: ["issue", "mine", "search", "team"] })]),
    );
    const { types } = (await t.backend.codeDescribe(t.member, { databaseId: t.databaseId, name: "TRACKER" })) as { types: string };
    for (const declaration of [
      "export default class Tracker {",
      "team(key: string): Promise<Team>;",
      "declare class Issue extends RpcTarget {",
      "move(status: Status): Promise<void>;",
      "edit(changes: IssueChanges): Promise<void>;",
      "delete(): Promise<void>;",
      "get id(): string;",
      "carryOver(): Promise<string[]>;",
      "/** Full-text search over identifiers, titles and descriptions (at most 25). */",
    ]) {
      expect(types).toContain(declaration);
    }
    // Nothing of how it works: private state and helpers stay out.
    expect(types).not.toContain("isLead");
    expect(types).not.toMatch(/#env|#record/);
  });

  it("hands out teams, cycles and issues as objects whose methods agents call", async () => {
    const t = await issueTracker();
    const { result } = await t.run(
      t.member,
      `export default async function (env) {
        const eng = env.TRACKER.team("eng");
        const progress = await eng.cycle().progress();       // pipelined: team → cycle → progress
        const mine = await env.TRACKER.mine();
        const summaries = await Promise.all(mine.map((issue) => issue.summary()));
        const [top] = mine;                                  // the most urgent
        await top.move("in_progress");
        await top.comment("On it: picked up by the standup agent");
        const filed = await eng.file("Document code mode for the tracker", { estimate: 2 });
        const found = await env.TRACKER.search("WebSocket");
        return {
          progress,
          mine: summaries.map((s) => s.identifier),
          top: await top.identifier,
          comments: await top.comments(),
          filed: await filed.summary(),
          found: await Promise.all(found.map((issue) => issue.identifier)),
        };
      }`,
    );
    expect(result).toMatchObject({
      progress: { issues: 7, done: 2, points: 18, pointsDone: 4 },
      mine: ["ENG-105", "ENG-103"],
      top: "ENG-105",
      comments: [{ author: "Devon Patel", body: "On it: picked up by the standup agent" }],
      filed: { identifier: "ENG-110", title: "Document code mode for the tracker", status: "todo", assignee: "Devon Patel", estimate: 2 },
      found: expect.arrayContaining(["ENG-101", "ENG-104"]),
    });
    expect((await t.readDoc("issues/iss_eng_105"))!.data).toMatchObject({ status: "in_progress" });
    expect((await t.readDoc("teams/eng"))!.data).toMatchObject({ nextNumber: 111 });
  });

  it("has the page write only through TRACKER: members' direct writes are refused, the binding's checked", async () => {
    const t = await issueTracker();
    // The rules give members no writes of their own: not issues, comments, or teams' counters.
    for (const write of [
      t.dbStub.updateRecord(t.member, "issues/iss_eng_103", { title: "Sneaky" }),
      t.dbStub.createRecord(t.member, "issues", { title: "ENG-104 again", identifier: "ENG-104", teamId: "eng" }),
      t.dbStub.updateRecord(t.member, "teams/eng", { nextNumber: 1 }),
      t.dbStub.createRecord(t.member, "issues/iss_eng_103/comments", { author: "Maya Chen", body: "Not really Maya" }),
      t.dbStub.deleteRecord(t.member, "issues/iss_eng_102"),
    ]) {
      expect(await failure(write)).toMatchObject({ code: "RULE_DENIED" });
    }

    // The page, as Devon: what pages/app.js does with env.TRACKER.
    const page = await t.pageEnv(t.member);
    expect(Object.keys(page)).toEqual(["CALLER", "DB", "TRACKER"]);
    await page.TRACKER.issue("ENG-103").edit({ title: "Fix flaky WebSocket reconnects", priority: 1, labels: ["lbl_bug", "lbl_bug"], estimate: null });
    expect((await t.readDoc("issues/iss_eng_103"))!.data).toMatchObject({
      title: "Fix flaky WebSocket reconnects",
      priority: 1,
      labels: ["lbl_bug"],
      estimate: null,
    });
    // The same rules as for agents: Devon closes only his own issues, and sets only issue fields.
    expect((await failure(page.TRACKER.issue("ENG-102").edit({ status: "done" }))).message).toContain(
      "ENG-102 is assigned to Maya Chen: only they or a lead may close it",
    );
    expect((await failure(page.TRACKER.issue("ENG-103").edit({ identifier: "ENG-1" }))).message).toContain("an issue has no field 'identifier'");
    expect((await failure(page.TRACKER.issue("ENG-103").edit({ priority: 9 }))).message).toContain("priority is 1 (urgent) to 4 (low)");

    // Filing: the binding mints the number (pipelined: file, then its id and identifier).
    const filed = page.TRACKER.team("ENG").file("Page-filed issue", { assignee: "", priority: 0, estimate: null, labels: ["lbl_ui"] });
    const [id, identifier] = await Promise.all([filed.id, filed.identifier]);
    expect(identifier).toBe("ENG-110");
    expect((await t.readDoc(`issues/${id}`))!.data).toMatchObject({
      title: "Page-filed issue",
      assignee: "",
      priority: 0,
      number: 110,
      reporter: "Devon Patel",
      reporterId: t.member.uid,
    });
    expect((await t.readDoc("teams/eng"))!.data).toMatchObject({ nextNumber: 111 });

    // Comments are signed by the binding with who wrote them.
    await page.TRACKER.issue("ENG-110").comment("  Filed from the page  ");
    expect(await page.TRACKER.issue("ENG-110").comments()).toEqual([
      { author: "Devon Patel", body: "Filed from the page", at: expect.any(String) },
    ]);

    // Deleting is for whoever filed it (or a lead), and takes its comments along.
    expect((await failure(page.TRACKER.issue("ENG-102").delete())).message).toContain("only whoever filed ENG-102, or a lead, may delete it");
    await page.TRACKER.issue("ENG-110").delete();
    expect(await t.readDoc(`issues/${id}`)).toBeNull();
    const { records } = await t.backend.recordsQuery(t.owner, {
      databaseId: t.databaseId,
      query: QueryRequestSchema.parse({ collection: `issues/${id}/comments` }),
    });
    expect(records).toEqual([]);
    page.close();
  });

  it("lets the binding decide who closes an issue: its assignee or a lead", async () => {
    const t = await issueTracker();
    // Devon closes his own issue (one pipelined round trip) but not Maya's.
    await t.run(t.member, `export default (env) => env.TRACKER.issue("ENG-103").move("done")`);
    expect((await t.readDoc("issues/iss_eng_103"))!.data).toMatchObject({ status: "done" });
    expect(await failure(t.run(t.member, `export default (env) => env.TRACKER.issue("ENG-102").move("done")`))).toMatchObject({
      code: "CODE_ERROR",
      message: expect.stringContaining("ENG-102 is assigned to Maya Chen: only they or a lead may close it"),
    });

    // Maya, an owner, leads: she closes anyone's issue, and carries the cycle's open issues over.
    await t.run(t.owner, `export default (env) => env.TRACKER.issue("ENG-104").move("canceled")`);
    const { result: carried } = await t.run(t.owner, `export default (env) => env.TRACKER.team("ENG").cycle().carryOver()`);
    expect([...(carried as string[])].sort()).toEqual(["ENG-102", "ENG-105", "ENG-107"]);
    for (const id of ["iss_eng_102", "iss_eng_105", "iss_eng_107"]) {
      expect((await t.readDoc(`issues/${id}`))!.data).toMatchObject({ cycleId: "cyc_15" });
    }
    expect((await t.readDoc("issues/iss_eng_101"))!.data).toMatchObject({ cycleId: "cyc_14" });
  });
});
