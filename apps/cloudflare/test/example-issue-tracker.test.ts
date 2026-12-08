import { describe, expect, it } from "vitest";
import { MAX_BATCH_OPS, parseJsonc, type BatchOperation, type DatabaseProjectManifest, type ProjectSeedDocument } from "@flamingo/protocol";
import MANIFEST from "../../../examples/issue-tracker/flamingo.jsonc?raw";
import RULES from "../../../examples/issue-tracker/flamingo.rules?raw";
import SEED from "../../../examples/issue-tracker/seed.jsonc?raw";
import TRACKER_SOURCE from "../../../examples/issue-tracker/bindings/Tracker.ts?raw";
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
    name: "Tracker",
    binding: { description: manifest.bindings!.Tracker!.description, source: TRACKER_SOURCE },
  });
  // Every member agents call is annotated, so its declarations say exactly what it does.
  expect(installed).not.toHaveProperty("typeWarnings");
  const run = (auth: typeof t.owner, code: string) => t.backend.codeExecute(auth, { databaseId: t.databaseId, code });
  return { ...t, run };
}

describe("examples/issue-tracker: agents work the tracker through env.Tracker's objects", () => {
  it("shows members' agents the Tracker binding, with the declarations its TypeScript makes", async () => {
    const t = await issueTracker();
    await expect(t.backend.codeDescribe(t.member, { databaseId: t.databaseId })).resolves.toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "Tracker", kind: "binding", methods: ["issue", "mine", "search", "team"] })]),
    );
    const { types } = (await t.backend.codeDescribe(t.member, { databaseId: t.databaseId, name: "Tracker" })) as { types: string };
    for (const declaration of [
      "export default class Tracker {",
      "team(key: string): Promise<Team>;",
      "declare class Issue extends RpcTarget {",
      "move(status: Status): Promise<void>;",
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
        const eng = env.Tracker.team("eng");
        const progress = await eng.cycle().progress();       // pipelined: team → cycle → progress
        const mine = await env.Tracker.mine();
        const summaries = await Promise.all(mine.map((issue) => issue.summary()));
        const [top] = mine;                                  // the most urgent
        await top.move("in_progress");
        await top.comment("On it: picked up by the standup agent");
        const filed = await eng.file("Document code mode for the tracker", { estimate: 2 });
        const found = await env.Tracker.search("WebSocket");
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

  it("lets the binding decide who closes an issue: its assignee or a lead", async () => {
    const t = await issueTracker();
    // Devon closes his own issue (one pipelined round trip) but not Maya's.
    await t.run(t.member, `export default (env) => env.Tracker.issue("ENG-103").move("done")`);
    expect((await t.readDoc("issues/iss_eng_103"))!.data).toMatchObject({ status: "done" });
    expect(await failure(t.run(t.member, `export default (env) => env.Tracker.issue("ENG-102").move("done")`))).toMatchObject({
      code: "CODE_ERROR",
      message: expect.stringContaining("ENG-102 is assigned to Maya Chen: only they or a lead may close it"),
    });

    // Maya, an owner, leads: she closes anyone's issue, and carries the cycle's open issues over.
    await t.run(t.owner, `export default (env) => env.Tracker.issue("ENG-104").move("canceled")`);
    const { result: carried } = await t.run(t.owner, `export default (env) => env.Tracker.team("ENG").cycle().carryOver()`);
    expect([...(carried as string[])].sort()).toEqual(["ENG-102", "ENG-105", "ENG-107"]);
    for (const id of ["iss_eng_102", "iss_eng_105", "iss_eng_107"]) {
      expect((await t.readDoc(`issues/${id}`))!.data).toMatchObject({ cycleId: "cyc_15" });
    }
    expect((await t.readDoc("issues/iss_eng_101"))!.data).toMatchObject({ cycleId: "cyc_14" });
  });
});
