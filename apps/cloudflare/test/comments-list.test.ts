import { describe, expect, it } from "vitest";
import type { CommentsListInput, CommentsListResult } from "@flamingo/commands";
import { createId, doNames, type AuthContext } from "@flamingo/protocol";
import { env } from "./env.ts";
import { setup } from "./code-setup.ts";

function asAgent(auth: AuthContext, handle: string): AuthContext {
  return { ...auth, actorAgent: { id: `mcp_${handle}`, name: handle, handle, kind: "coding" } };
}

/** An org with two sites, and comments by its owner and a member on both. */
async function setupTwoSites(label: string) {
  const t = await setup(label, { owner: "Alice", member: "Bob" });
  const second = await env.ORG_DO.getByName(doNames.org(t.owner.orgId)).createDatabase({
    name: "Second site",
    ownerId: t.owner.uid,
  });
  const alice = asAgent(t.owner, "alice-agent");
  const bob = asAgent(t.member, "bob-agent");
  const post = async (auth: AuthContext, siteId: string, route: string, body: string) => {
    const created = await t.backend.commentsManage(auth, { siteId, action: "create", route, body });
    if (created.action !== "create") throw new Error("expected create result");
    return created.thread.id;
  };
  const reply = (auth: AuthContext, siteId: string, threadId: string, body: string) =>
    t.backend.commentsManage(auth, { siteId, action: "reply", threadId, body });
  const list = async (auth: AuthContext, input: Omit<CommentsListInput, "action"> = {}): Promise<CommentsListResult> => {
    const result = await t.backend.commentsManage(auth, { action: "list", ...input });
    if (result.action !== "list") throw new Error("expected list result");
    return result;
  };
  return { ...t, first: t.databaseId, second: second.id, alice, bob, post, reply, list };
}

const ids = (result: CommentsListResult) => result.threads.map((thread) => thread.id);

describe("comments_manage list across sites", () => {
  it("lists every site's threads, newest first, each with its site and URL", async () => {
    const t = await setupTwoSites("comments-all-sites");
    const a = await t.post(t.bob, t.first, "/", "one");
    const b = await t.post(t.bob, t.second, "/pricing", "two");
    const c = await t.post(t.alice, t.first, "/about", "three");

    const all = await t.list(t.reader);
    expect(all).toMatchObject({ siteId: null, status: "open", total: 3 });
    expect(all).not.toHaveProperty("unavailable");
    expect(ids(all)).toEqual([c, b, a]);
    expect(all.threads[1]).toMatchObject({ site: { id: t.second, name: "Second site" }, route: "/pricing" });
    // The same link that the site's own list gives.
    expect(all.threads[1]!.url).toBe((await t.list(t.reader, { siteId: t.second })).threads[0]!.url);

    const limited = await t.list(t.reader, { limit: 2 });
    expect(limited.total).toBe(3);
    expect(ids(limited)).toEqual([c, b]);

    await t.backend.commentsManage(t.alice, { siteId: t.second, action: "resolve", threadId: b });
    expect(ids(await t.list(t.reader))).toEqual([c, a]);
    expect(ids(await t.list(t.reader, { status: "resolved" }))).toEqual([b]);
    expect(ids(await t.list(t.reader, { status: "all", route: "/pricing" }))).toEqual([b]);
  });

  it("keeps only the threads the caller started or replied to with `mine`, with their replies", async () => {
    const t = await setupTwoSites("comments-mine");
    const started = await t.post(t.bob, t.first, "/", "mine");
    const joined = await t.post(t.alice, t.second, "/", "Alice's, Bob replies");
    await t.post(t.alice, t.second, "/", "Alice's alone");
    await t.reply(t.bob, t.second, joined, "Bob's reply");
    await t.reply(t.alice, t.second, joined, "Alice's reply");

    // Read as Bob himself: what his agent posted for him is his.
    const mine = await t.list(t.reader, { mine: true });
    expect(mine).toMatchObject({ mine: true, total: 2 });
    expect(ids(mine)).toEqual([joined, started]);
    expect(mine.threads[0]!.replyCount).toBe(2);
    expect(mine.threads[0]!.myReplies?.map((r) => r.body)).toEqual(["Bob's reply"]);
    expect(mine.threads[1]!.myReplies).toEqual([]);

    expect(ids(await t.list(t.reader, { siteId: t.second, mine: true }))).toEqual([joined]);
    expect(ids(await t.list(t.reader, { siteId: t.second, mine: true, route: "/" }))).toEqual([joined]);
  });

  it("shows a guest only the sites opened to them", async () => {
    const t = await setupTwoSites("comments-guest");
    const visible = await t.post(t.alice, t.first, "/", "for the guest");
    await t.post(t.alice, t.second, "/", "not for the guest");
    const uid = createId("user");
    const member = { id: `mem_${t.owner.orgId}:${uid}`, roles: ["guest"], siteGrants: [t.first], isGuest: true };
    await env.MEMBER_DO.getByName(doNames.member(t.owner.orgId, uid)).upsertMember({
      orgId: t.owner.orgId,
      principalId: uid,
      principalType: "user",
      roles: ["guest"],
      siteGrants: [t.first],
    });
    await t.dbStub.setPrincipalRoles(t.owner, uid, ["viewer"]);
    const guest: AuthContext = { ...t.reader, uid, member, isGuest: true };
    const result = await t.list(guest);
    expect(JSON.stringify(result)).not.toContain(t.second);
    expect(ids(result)).toEqual([visible]);
  });

  it("names a site that refuses the caller, and still lists the others", async () => {
    const t = await setupTwoSites("comments-unavailable");
    const visible = await t.post(t.alice, t.first, "/", "readable");
    await t.post(t.alice, t.second, "/", "no grant");
    const limited: AuthContext = { ...t.reader, member: { ...t.reader.member!, siteGrants: [t.first] } };
    const result = await t.list(limited);
    expect(ids(result)).toEqual([visible]);
    expect(result.unavailable).toMatchObject([{ site: { id: t.second, name: "Second site" }, code: "FORBIDDEN_SCOPE" }]);
  });
});
