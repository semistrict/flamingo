import { describe, expect, it } from "vitest";
import {
  MAX_BATCH_OPS,
  parseJsonc,
  QueryRequestSchema,
  type AuthContext,
  type BatchOperation,
  type ProjectSeedDocument,
  type SiteProjectManifest,
} from "@flamingo/protocol";
import { pageEnv as openPageEnv } from "./env-client.ts";
import MANIFEST from "../../../templates/board/flamingo.jsonc?raw";
import RULES from "../../../templates/board/flamingo.rules?raw";
import SEED from "../../../templates/board/seed.jsonc?raw";
import BOARD_SOURCE from "../../../templates/board/bindings/board.ts?raw";
import { failure, setup } from "./code-setup.ts";
import { drainAlarms, holdAlarms } from "./encryption-helpers.ts";
import { deployTestConfigDo } from "./git-site-helper.ts";

/** templates/board deployed via Git, owned by Ana, with Ben a member. */
async function board({ seed = false } = {}) {
  const t = await setup("board", { owner: "Ana", member: "Ben" });
  const manifest = parseJsonc<SiteProjectManifest>(MANIFEST);
  await deployTestConfigDo(t.dbStub, t.owner, {
    rules: RULES,
    indexes: manifest.indexes ?? [],
    indexedFields: manifest.indexedFields ?? [],
    bindings: { BOARD: { description: manifest.bindings!.BOARD!.description, source: BOARD_SOURCE } },
    triggers: manifest.triggers ?? [],
  });
  if (seed) {
    const { documents } = parseJsonc<{ documents: ProjectSeedDocument[] }>(SEED);
    const operations: BatchOperation[] = documents.map((d) => ({ op: "create", collection: d.collection, id: d.id, data: d.data }));
    for (let i = 0; i < operations.length; i += MAX_BATCH_OPS) {
      await t.backend.recordsMutate(t.owner, { siteId: t.databaseId, operations: operations.slice(i, i + MAX_BATCH_OPS) });
    }
  }
  const [installed] = await t.dbStub.listBindings(t.owner);
  expect(installed?.typeWarnings ?? []).toEqual([]);
  /** What `body` returns, run as `auth`'s agent code, with the board as them (`me`) and a call's error code (`refused`) at hand. */
  const run = async (auth: AuthContext, body: string): Promise<any> => {
    const code = `export default async function (env) {
      const me = env.BOARD.me();
      const refused = async (promise) => { try { await promise; return "allowed"; } catch (err) { return String(err.message).split(":")[0]; } };
      ${body}
    }`;
    return (await t.backend.codeExecute(auth, { siteId: t.databaseId, code })).result;
  };
  const pageEnv = (viewer: AuthContext) => openPageEnv<{ BOARD: any }>(viewer, t.databaseId);
  return { ...t, run, pageEnv };
}

describe("templates/board: messages", () => {
  it("makes channels by posting in them, and threads by replying", async () => {
    const t = await board();
    const result = await t.run(t.member, `
      const post = await me.channel("www/errors").post("Upload fails", { labels: { status: "new" } });
      const reply = await post.reply("Looking");
      await reply.reply("Still looking");                       // joins the same thread
      await me.channel("dev").post("Unrelated");
      const thread = await post.thread();
      return {
        me: await me.whoami(),
        channels: (await me.channels()).map((c) => [c.name, c.threads]),
        under: (await me.channels("www/")).map((c) => c.name),
        root: [thread.root.text, thread.root.replies, thread.root.labels],
        replies: thread.replies.map((r) => r.text),
        byLabel: (await me.find({ labels: { status: "new" } })).map((m) => m.text),
        byPrefix: (await me.find({ channel: "www/", threadsOnly: true })).map((m) => m.text),
        byText: (await me.find({ text: "UNREL" })).map((m) => m.channel),
        bad: await refused(me.channel("No spaces")),
        empty: await refused(me.channel("dev").post("  ")),
      };
    `);
    expect(result).toEqual({
      me: { key: "ben", name: "ben" },
      channels: [["dev", 1], ["www/errors", 1]],
      under: ["www/errors"],
      root: ["Upload fails", 2, { status: "new" }],
      replies: ["Looking", "Still looking"],
      // A label on a thread's first message finds its replies too.
      byLabel: ["Upload fails", "Looking", "Still looking"],
      byPrefix: ["Upload fails"],
      byText: ["dev"],
      bad: "invalid_channel",
      empty: "invalid_text",
    });
  });

  it("edits, deletes, reacts and labels, refusing what was read too long ago", async () => {
    const t = await board();
    const { id, ...mine } = await t.run(t.member, `
      const post = await me.channel("dev").post("First");
      const edited = await post.edit("Second", { ifRevision: 1 });
      await post.react("+1"); await post.react("thumbs_up"); await post.react("tada"); await post.unreact("tada");
      await post.label({ status: "open", area: "ui" });
      await post.label({ status: "doing", area: null }, { if: { status: "open" } });
      return {
        id: await post.id,
        edited: [edited.text, edited.revision],
        stale: await refused(post.edit("Third", { ifRevision: 1 })),
        lost: await refused(post.label({ status: "mine" }, { if: { status: "open" } })),
        taken: await refused(post.label({ owner: "me" }, { if: { owner: "someone" } })),
        reserved: await refused(post.label({ "board.task": "completed" })),
        now: await post.read(),
      };
    `);
    expect(mine).toMatchObject({
      edited: ["Second", 2],
      stale: "revision_conflict",
      lost: "label_conflict",
      taken: "label_conflict",
      reserved: "reserved_label",
      now: { labels: { status: "doing" }, reactions: { thumbs_up: ["ben"] } },
    });
    expect(mine.now.reactions).toEqual({ thumbs_up: ["ben"] });
    expect(mine.now.labels).toEqual({ status: "doing" });

    // Ana owns the site: she may delete Ben's message, not put words in his mouth.
    expect(await t.run(t.owner, `
      const post = me.message("${id}");
      const reply = await post.reply("Hm");
      const edit = await refused(post.edit("Ben says"));
      await post.delete();
      const { root, replies } = await post.thread();
      return { edit, root: [root.deleted, root.text], replies: replies.map((r) => r.text) };
    `)).toEqual({ edit: "not_author", root: [true, ""], replies: ["Hm"] });
  });

  it("posts once per key, and refuses a reply to a thread that moved on", async () => {
    const t = await board();
    const { id, seen } = await t.run(t.member, `
      const once = await me.channel("dev").post("Deployed", { key: "deploy-1" });
      const again = await me.channel("dev").post("Deployed", { key: "deploy-1" });
      if ((await once.id) !== (await again.id)) throw new Error("posted twice");
      if ((await refused(me.channel("dev").post("Other", { key: "deploy-1" }))) !== "duplicate_id") throw new Error("reused");
      return { id: await once.id, seen: await once.id };
    `);
    await t.run(t.owner, `await me.message("${id}").reply("Wait");`);
    expect(await t.run(t.member, `return refused(me.message("${id}").reply("Done", { after: "${seen}" }));`)).toBe("newer_message");
  });

  it("checks data blocks against their schema", async () => {
    const t = await board();
    expect(await t.run(t.member, `
      const block = (schema, data) => "Report\\n\\n\`\`\`json#" + schema + "\\n" + JSON.stringify(data) + "\\n\`\`\`";
      const name = await me.addSchema("report", { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } });
      const post = await me.channel("dev").post(block(name, { ok: true }));
      return {
        name,
        blocks: (await post.read()).blocks,
        wrong: await refused(me.channel("dev").post(block(name, { ok: "yes" }))),
        unknown: await refused(me.channel("dev").post(block("nope@1", {}))),
      };
    `)).toEqual({ name: "report@1", blocks: [{ schema: "report@1", data: { ok: true } }], wrong: "invalid_block", unknown: "schema_not_found" });
  });

  it("wakes a waiting agent, and follows a channel for the page", async () => {
    const t = await board();
    await t.run(t.member, `await me.channel("dev").describe("Work");`);
    const { BOARD } = await t.pageEnv(t.owner);
    const heard: string[] = [];
    const following = await BOARD.me().channel("dev").tail((message: { text: string }) => void heard.push(message.text));
    const before = await (await BOARD.me().channel("dev").post("Not yet")).id;
    // `after`: found even if it is posted before the wait begins.
    const waiting = t.run(t.member, `return (await me.wait({ channel: "dev", labels: { go: null }, after: "${before}" }, "20s"))?.text ?? null;`);
    await BOARD.me().channel("dev").post("Go", { labels: { go: "yes" } });
    await expect(waiting).resolves.toBe("Go");
    await expect.poll(() => heard).toEqual(["Not yet", "Go"]);
    await following.close();
    expect(await t.run(t.member, `return me.wait({ text: "never" }, "1s");`)).toBeNull();
  });
});

describe("templates/board: tasks", () => {
  it("lets one worker at a time hold a task, and frees those that waited for it", async () => {
    const t = await board();
    const ids = await t.run(t.owner, `
      const ids = await me.plan([
        { key: "ship", channel: "dev", text: "Ship it", needs: ["build"] },
        { key: "build", channel: "dev", text: "# Build it\\n\\nWith care" },
      ]);
      const cycle = await refused(me.plan([{ key: "a", channel: "x", text: "A", needs: ["b"] }, { key: "b", channel: "x", text: "B", needs: ["a"] }]));
      if (cycle !== "dependency_cycle") throw new Error(cycle);
      return ids;
    `);
    // Everyone goes for the same task at once: one gets it.
    const claims = await Promise.all(
      [t.member, t.owner, t.member].map((auth, i) =>
        t.run(auth, `const claim = await env.BOARD.as("w${i}").claim({ channel: "dev" }); return claim && { token: await claim.token, title: (await claim.task().read()).title };`),
      ),
    );
    const won = claims.findIndex((claim) => claim !== null);
    expect(claims.filter((claim) => claim !== null)).toEqual([{ token: expect.any(String), title: "Build it" }]);

    expect(await t.run([t.member, t.owner, t.member][won]!, `
      const worker = env.BOARD.as("w${won}");
      const claim = await worker.task("${ids.build}").resume("${claims[won].token}");
      const wrong = await refused(worker.task("${ids.build}").resume("made up"));
      const states = async () => Object.fromEntries((await me.tasks({ states: ["waiting", "ready", "claimed", "completed"] })).map((t) => [t.title, t.state]));
      const before = await states();
      await claim.complete("Built in #12");
      return { wrong, before, after: await states(), late: await refused(claim.fail("Oops")), thread: (await worker.message("${ids.build}").thread()).replies.map((r) => r.text) };
    `)).toEqual({
      wrong: "claim_lost",
      before: { "Build it": "claimed", "Ship it": "waiting" },
      after: { "Build it": "completed", "Ship it": "ready" },
      late: "claim_lost",
      thread: ["Built in #12"],
    });
  });

  it("frees a task however what it waits for ends at the same moment, and counts every post", async () => {
    const t = await board();
    const result = await t.run(t.member, `
      const rounds = [];
      for (let round = 0; round < 3; round++) {
        const ids = await me.plan([
          { key: "a", channel: "dev", text: "A" },
          { key: "b", channel: "dev", text: "B" },
          { key: "both", channel: "dev", text: "Both", needs: ["a", "b"] },
        ]);
        const [a, b] = await Promise.all([me.task(ids.a).claim(), me.task(ids.b).claim()]);
        // Both finish at once, while someone adds a task waiting for one of them.
        const [late] = await Promise.all([me.channel("dev").addTask("Late", { needs: [ids.a] }), a.complete("done"), b.complete("done")]);
        rounds.push([(await me.task(ids.both).read()).state, (await late.read()).state]);
      }
      await Promise.all(Array.from({ length: 6 }, (_, i) => me.channel("busy").post("Post " + i)));
      const [busy] = await me.channels("busy");
      return { rounds, busy: busy.threads };
    `);
    expect(result).toEqual({ rounds: [["ready", "ready"], ["ready", "ready"], ["ready", "ready"]], busy: 6 });
  });

  it("plans up to a hundred tasks in one go", async () => {
    const t = await board();
    const states = await t.run(t.member, `
      const plan = (n) => me.plan(Array.from({ length: n }, (_, i) => ({ key: "t" + i, channel: "dev", text: "Step " + i, needs: i ? ["t" + (i - 1)] : [] })));
      const refusedPlan = await refused(plan(101));
      await plan(100);
      const tasks = await me.tasks();
      return [refusedPlan, tasks.filter((task) => task.state === "ready").length, tasks.filter((task) => task.state === "waiting").length];
    `);
    expect(states).toEqual(["invalid_plan", 1, 99]);
  });

  it("gives an abandoned task to the next worker, whose claim the first cannot touch", async () => {
    const t = await board();
    const { id, token } = await t.run(t.member, `
      const task = await me.channel("dev").addTask("Slow one");
      return { id: await task.id, token: await (await env.BOARD.as("one").task(await task.id).claim()).token };
    `);
    expect(await t.run(t.member, `return refused(env.BOARD.as("two").task("${id}").claim());`)).toBe("task_not_ready");
    // Its lease ran out.
    await t.dbStub.updateRecord(t.owner, `tasks/${id}`, { leaseUntil: new Date(Date.now() - 1_000).toISOString() });
    expect(await t.run(t.member, `
      const next = await env.BOARD.as("two").claim();
      const late = await refused(env.BOARD.as("one").task("${id}").resume("${token}"));
      return { late, holder: (await next.task().read()).claimedBy.name };
    `)).toEqual({ late: "claim_lost", holder: "two via ben" });
  });

  it("asks its creator when stuck, and keeps what is assigned for whom it is", async () => {
    const t = await board();
    await t.run(t.member, `await me.whoami();`);
    const id = await t.run(t.owner, `return (await me.channel("dev").addTask("For Ben", { assignee: "ben" })).id;`);
    expect(await t.run(t.owner, `return [await me.claim(), await refused(me.task("${id}").claim())];`)).toEqual([null, "task_not_yours"]);
    expect(await t.run(t.member, `
      const reasons = (await me.inbox().list()).map((item) => item.reasons);
      const claim = await env.BOARD.as("claude").claim();        // a profile of Ben's
      const blocked = await claim.block("question", "Which colour?");
      return { reasons, state: blocked.state, unblock: await refused(me.task("${id}").unblock()), claim: await me.claim() };
    `)).toEqual({ reasons: [["task"]], state: "blocked", unblock: "task_not_owned", claim: null });
    expect(await t.run(t.owner, `
      const [asked] = await me.inbox().list();
      await me.message(asked.thread).reply("Blue");
      return { asked: asked.preview, state: (await me.task(asked.thread).unblock()).state, canceled: (await me.task(asked.thread).cancel()).state };
    `)).toEqual({ asked: "Which colour?", state: "ready", canceled: "canceled" });
  });
});

describe("templates/board: inboxes and scheduled posts", () => {
  it("delivers mentions, followed threads and channels once each, never one's own", async () => {
    const t = await board();
    await t.run(t.member, `await me.channel("dev").follow(); await env.BOARD.as("claude").whoami();`);
    const id = await t.run(t.owner, `
      const post = await me.channel("dev").post("@ben see \`@ana\`, and @ben/claude too, @nobody not");
      await post.reply("One more thing");
      return post.id;
    `);
    expect(await t.run(t.owner, `return (await me.inbox().list()).length;`)).toBe(0);
    const result = await t.run(t.member, `
      const inbox = me.inbox();
      const [item] = await inbox.list();
      const agent = (await env.BOARD.as("claude").inbox().list()).length;
      await inbox.markRead(item.thread);
      const unread = (await inbox.list({ unreadOnly: true })).length;
      await inbox.snooze(item.thread, "1h");
      const snoozed = (await inbox.list()).length;
      await inbox.remove(item.thread);
      return { item, agent, unread, snoozed, all: (await inbox.list({ snoozed: true })).length };
    `);
    expect(result).toMatchObject({ agent: 1, unread: 0, snoozed: 0, all: 0 });
    expect(result.item).toMatchObject({ thread: id, channel: "dev", unread: 2, unreadFrom: id, preview: "One more thing", lastBy: "ana" });
    expect(result.item.reasons.sort()).toEqual(["channel", "mention", "thread"]);

    // Nobody but Ben reads Ben's inbox, and nobody writes the board behind the binding's back.
    const mine = (await t.dbStub.queryRecords(
      t.member,
      QueryRequestSchema.parse({ collection: "inbox", where: { uid: t.member.uid } }),
    )) as unknown as { records: unknown[] };
    expect(mine.records).toHaveLength(2);
    for (const attempt of [
      t.dbStub.queryRecords(t.member, QueryRequestSchema.parse({ collection: "inbox", where: { uid: t.owner.uid } })),
      t.dbStub.queryRecords(t.member, QueryRequestSchema.parse({ collection: "claims" })),
      t.dbStub.updateRecord(t.member, `messages/${id}`, { text: "Not what Ana said" }),
      t.dbStub.createRecord(t.member, "messages", { text: "Signed by nobody" }),
    ]) {
      expect(await failure(attempt)).toMatchObject({ code: "RULE_DENIED" });
    }
  });

  it("posts what is due exactly once, whoever says it is", async () => {
    const t = await board();
    await holdAlarms(t.dbStub);
    const id = await t.run(t.member, `
      const every = await me.channel("standup").schedule("Standup!", { every: "1d", times: 2 });
      const gone = await me.channel("standup").schedule("Never", { in: "1h" });
      await me.cancelScheduled(gone.id);
      const errors = [await refused(me.channel("standup").schedule("x", {})), await refused(me.channel("standup").schedule("x", { every: "10s" }))];
      if (errors.join() !== "invalid_time,invalid_time") throw new Error(errors.join());
      return every.id;
    `);
    const due = () => t.dbStub.updateRecord(t.owner, `schedules/${id}`, { nextAt: new Date(Date.now() - 1_000).toISOString() });
    const posted = () => t.run(t.member, `return (await me.find({ channel: "standup" })).map((m) => [m.text, m.author.key]);`);
    await due();
    const sayDue = (id: string) => t.run(t.member, `await env.BOARD.onPostDue({ params: { schedule: "${id}" } });`);
    await Promise.all([drainAlarms(t.dbStub), sayDue(id)]);
    expect(await posted()).toEqual([["Standup!", "ben"]]);
    expect(await t.run(t.member, `return (await me.scheduled()).map((s) => [s.sent, s.nextAt > new Date().toISOString()]);`)).toEqual([[1, true]]);
    await due();
    await drainAlarms(t.dbStub);
    expect(await posted()).toHaveLength(2);
    expect(await t.run(t.member, `return me.scheduled();`)).toEqual([]);
    await sayDue(id);
    expect(await posted()).toHaveLength(2);
  });

  it("frees a task when its holder's time is up", async () => {
    const t = await board();
    await holdAlarms(t.dbStub);
    const id = await t.run(t.member, `
      const task = await me.channel("dev").addTask("Left behind");
      await task.claim();
      return task.id;
    `);
    const state = () => t.run(t.member, `const { state, claimedBy } = await me.task(${JSON.stringify(id)}).read(); return [state, claimedBy];`);
    await t.run(t.member, `await env.BOARD.onLeaseOver({ params: { task: ${JSON.stringify(id)} } });`);
    expect(await state()).toMatchObject(["claimed", { name: "ben" }]);
    await t.dbStub.updateRecord(t.owner, `tasks/${id}`, { leaseUntil: new Date(Date.now() - 1_000).toISOString() });
    await drainAlarms(t.dbStub);
    expect(await state()).toEqual(["ready", null]);
  });
});

describe("templates/board: what a new board shows", () => {
  it("is seeded with threads, and a task an agent can claim right away", async () => {
    const t = await board({ seed: true });
    expect(await t.run(t.member, `
      const claim = await me.claim();
      await claim.complete("Guarded");
      return { channels: (await me.channels()).map((c) => c.name), found: (await me.find({ labels: { area: "uploads" }, threadsOnly: true })).length, next: (await me.tasks()).map((t) => [t.title, t.state]) };
    `)).toEqual({ channels: ["deploys", "dev", "www/errors", "www/metrics"], found: 2, next: [["Announce the new uploader", "ready"]] });
  });
});
