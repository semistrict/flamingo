import { describe, expect, it } from "vitest";
import { RESERVED_COMMENTS_COLLECTION, type AuthContext } from "@flamingo/protocol";
import { failure, setup } from "./code-setup.ts";

const ORIGIN = "https://flamingo.test";

function asNamedAgent(auth: AuthContext, name: string, handle: string): AuthContext {
  return {
    ...auth,
    actorAgent: { id: `mcp_${handle}`, name, handle, kind: "coding" },
  };
}

function asShellComments(auth: AuthContext): AuthContext {
  return { ...auth, surface: "comments" };
}

describe("Wave 17B: first-class comments_manage backend & Security Rules", () => {
  it("supports full lifecycle create → list → reply → get → resolve → reopen → delete as a named agent", { timeout: 15_000 }, async () => {
    const t = await setup("comments-manage-lifecycle", { owner: "Alice", member: "Bob" });
    const siteBase = `${ORIGIN}/sites/${t.owner.orgId}/${t.databaseId}`;
    const ownerAgent = asNamedAgent(t.owner, "Claude Reviewer", "claude-reviewer");
    const peerAgent = asNamedAgent(t.member, "QA Bot", "qa-bot");
    const peerShell = asShellComments(t.member);

    // Seed two hosted pages
    await t.backend.pagesManage(t.owner, {
      databaseId: t.databaseId,
      action: "create",
      route: "/",
      title: "Home",
      body: "<h1>Home</h1>",
    });
    await t.backend.pagesManage(t.owner, {
      databaseId: t.databaseId,
      action: "create",
      route: "/pricing",
      title: "Pricing",
      body: "<h1>Pricing</h1><p>Starter tier is free.</p>",
    });

    // 1. Create a general page comment on default route '/' and a quoted text comment on '/pricing'
    const homeCreated = await t.backend.commentsManage(ownerAgent, {
      databaseId: t.databaseId,
      action: "create",
      body: "Welcome feedback here @qa-bot",
    });
    expect(homeCreated.action).toBe("create");
    if (homeCreated.action !== "create") throw new Error("expected create result");
    expect(homeCreated.url).toBe(`${siteBase}/`);
    expect(homeCreated.thread).toMatchObject({
      route: "/",
      url: `${siteBase}/`,
      status: "open",
      body: "Welcome feedback here @qa-bot",
      anchor: { type: "page" },
      author: {
        id: t.owner.uid,
        name: "Alice",
        agentName: "Claude Reviewer",
        isOwner: true,
      },
      resolvedBy: null,
      resolvedAt: null,
      replyCount: 0,
    });

    const pricingCreated = await t.backend.commentsManage(peerAgent, {
      databaseId: t.databaseId,
      action: "create",
      route: "/pricing/",
      body: "Hey @Claude-Reviewer, should Starter tier mention limits?",
      quote: "Starter tier is free.",
    });
    expect(pricingCreated.action).toBe("create");
    if (pricingCreated.action !== "create") throw new Error("expected create result");
    expect(pricingCreated.url).toBe(`${siteBase}/pricing`);
    expect(pricingCreated.thread).toMatchObject({
      route: "/pricing",
      url: `${siteBase}/pricing`,
      status: "open",
      anchor: { type: "text", exact: "Starter tier is free." },
      author: {
        id: t.member.uid,
        name: "Bob",
        agentName: "QA Bot",
        isOwner: false,
      },
      replyCount: 0,
    });

    // 2. Reply to the pricing thread as ownerAgent and add reactions on thread + reply
    const reply1 = await t.backend.commentsManage(ownerAgent, {
      databaseId: t.databaseId,
      action: "reply",
      threadId: pricingCreated.thread.id,
      body: "Good catch @qa-bot — updating the table now.",
    });
    expect(reply1.action).toBe("reply");
    if (reply1.action !== "reply") throw new Error("expected reply result");
    expect(reply1.threadId).toBe(pricingCreated.thread.id);
    expect(reply1.reply).toMatchObject({
      body: "Good catch @qa-bot — updating the table now.",
      author: {
        id: t.owner.uid,
        name: "Alice",
        agentName: "Claude Reviewer",
        isOwner: true,
      },
      reactions: {},
    });

    const reply2 = await t.backend.commentsManage(peerAgent, {
      databaseId: t.databaseId,
      action: "reply",
      threadId: pricingCreated.thread.id,
      body: "Looks good to me @alice!",
    });
    expect(reply2.action).toBe("reply");
    if (reply2.action !== "reply") throw new Error("expected reply result");

    // Add thread & reply reactions via DatabaseDO (same format as Shell UI)
    await t.dbStub.createRecord(
      peerShell,
      `${RESERVED_COMMENTS_COLLECTION}/${pricingCreated.thread.id}/reactions`,
      { emojis: ["👍", "🔥"] },
      { id: t.member.uid! },
    );
    await t.dbStub.createRecord(
      asShellComments(t.owner),
      `${RESERVED_COMMENTS_COLLECTION}/${pricingCreated.thread.id}/reactions`,
      { emojis: ["👍"] },
      { id: t.owner.uid! },
    );
    await t.dbStub.createRecord(
      peerShell,
      `${RESERVED_COMMENTS_COLLECTION}/${pricingCreated.thread.id}/replies/${reply1.reply.id}/reactions`,
      { emojis: ["🎉"] },
      { id: t.member.uid! },
    );

    // 3. `get` returns the full thread with replies in chronological order & aggregated reactions
    const fetched = await t.backend.commentsManage(t.reader, {
      databaseId: t.databaseId,
      action: "get",
      threadId: pricingCreated.thread.id,
    });
    expect(fetched.action).toBe("get");
    if (fetched.action !== "get") throw new Error("expected get result");
    expect(fetched.thread.replyCount).toBe(2);
    expect(fetched.thread.url).toBe(`${siteBase}/pricing`);
    expect(fetched.thread.reactions?.["🔥"]).toEqual([t.member.uid]);
    expect(new Set(fetched.thread.reactions?.["👍"])).toEqual(new Set([t.member.uid, t.owner.uid]));
    expect(fetched.thread.replies?.map((r) => r.id)).toEqual([reply1.reply.id, reply2.reply.id]);
    expect(fetched.thread.replies?.[0]?.reactions).toEqual({ "🎉": [t.member.uid] });

    // 4. `list` supports status, route, mention (thread + reply case-insensitive), and limit filters
    const openList = await t.backend.commentsManage(t.reader, {
      databaseId: t.databaseId,
      action: "list",
    });
    expect(openList.action).toBe("list");
    if (openList.action !== "list") throw new Error("expected list result");
    expect(openList.status).toBe("open");
    expect(openList.total).toBe(2);
    expect(openList.threads).toHaveLength(2);
    const listedPricing = openList.threads.find((th) => th.id === pricingCreated.thread.id);
    expect(listedPricing).toMatchObject({
      route: "/pricing",
      url: `${siteBase}/pricing`,
      replyCount: 2,
    });

    const routeFiltered = await t.backend.commentsManage(t.reader, {
      databaseId: t.databaseId,
      action: "list",
      route: "/pricing",
    });
    expect(routeFiltered.action).toBe("list");
    if (routeFiltered.action !== "list") throw new Error("expected list result");
    expect(routeFiltered.threads.map((th) => th.id)).toEqual([pricingCreated.thread.id]);
    expect(routeFiltered.threads[0]?.replyCount).toBe(2);

    const mentionInThread = await t.backend.commentsManage(t.reader, {
      databaseId: t.databaseId,
      action: "list",
      mention: "@claude-reviewer",
    });
    expect(mentionInThread.action).toBe("list");
    if (mentionInThread.action !== "list") throw new Error("expected list result");
    expect(mentionInThread.threads.map((th) => th.id)).toEqual([pricingCreated.thread.id]);

    // Mention appearing in a reply also matches the parent thread
    const mentionInReply = await t.backend.commentsManage(t.reader, {
      databaseId: t.databaseId,
      action: "list",
      mention: "ALICE",
    });
    expect(mentionInReply.action).toBe("list");
    if (mentionInReply.action !== "list") throw new Error("expected list result");
    expect(mentionInReply.threads.map((th) => th.id)).toEqual([pricingCreated.thread.id]);

    const limited = await t.backend.commentsManage(t.reader, {
      databaseId: t.databaseId,
      action: "list",
      limit: 1,
    });
    expect(limited.action).toBe("list");
    if (limited.action !== "list") throw new Error("expected list result");
    expect(limited.total).toBe(2);
    expect(limited.threads).toHaveLength(1);

    // 5. `resolve` stamps resolvedBy & resolvedAt, hides from default `open` list, shows in `resolved` & `all`
    const resolved = await t.backend.commentsManage(ownerAgent, {
      databaseId: t.databaseId,
      action: "resolve",
      threadId: pricingCreated.thread.id,
    });
    expect(resolved.action).toBe("resolve");
    if (resolved.action !== "resolve") throw new Error("expected resolve result");
    expect(resolved.thread.status).toBe("resolved");
    expect(resolved.thread.resolvedBy).toMatchObject({
      id: t.owner.uid,
      name: "Alice",
      agentName: "Claude Reviewer",
      isOwner: true,
    });
    expect(resolved.thread.resolvedAt).toBeTruthy();
    expect(resolved.thread.replyCount).toBe(2);

    const openAfterResolve = await t.backend.commentsManage(t.reader, {
      databaseId: t.databaseId,
      action: "list",
      status: "open",
    });
    if (openAfterResolve.action !== "list") throw new Error("expected list result");
    expect(openAfterResolve.threads.map((th) => th.id)).toEqual([homeCreated.thread.id]);

    const resolvedList = await t.backend.commentsManage(t.reader, {
      databaseId: t.databaseId,
      action: "list",
      status: "resolved",
    });
    if (resolvedList.action !== "list") throw new Error("expected list result");
    expect(resolvedList.threads.map((th) => th.id)).toEqual([pricingCreated.thread.id]);

    // 6. `reopen` clears resolvedBy & resolvedAt
    const reopened = await t.backend.commentsManage(peerAgent, {
      databaseId: t.databaseId,
      action: "reopen",
      threadId: pricingCreated.thread.id,
    });
    expect(reopened.action).toBe("reopen");
    if (reopened.action !== "reopen") throw new Error("expected reopen result");
    expect(reopened.thread.status).toBe("open");
    expect(reopened.thread.resolvedBy).toBeNull();
    expect(reopened.thread.resolvedAt).toBeNull();

    // 7. `delete` single reply removes the reply + its reactions while preserving the thread
    const deletedReply = await t.backend.commentsManage(ownerAgent, {
      databaseId: t.databaseId,
      action: "delete",
      threadId: pricingCreated.thread.id,
      replyId: reply1.reply.id,
    });
    expect(deletedReply).toMatchObject({
      action: "delete",
      databaseId: t.databaseId,
      deleted: true,
      threadId: pricingCreated.thread.id,
      replyId: reply1.reply.id,
      deletedChildren: 1,
    });
    expect(
      await t.readDoc(`${RESERVED_COMMENTS_COLLECTION}/${pricingCreated.thread.id}/replies/${reply1.reply.id}`),
    ).toBeNull();
    expect(
      await t.readDoc(
        `${RESERVED_COMMENTS_COLLECTION}/${pricingCreated.thread.id}/replies/${reply1.reply.id}/reactions/${t.member.uid}`,
      ),
    ).toBeNull();

    // 8. `delete` whole thread removes the thread + remaining child replies & reactions
    const deletedThread = await t.backend.commentsManage(ownerAgent, {
      databaseId: t.databaseId,
      action: "delete",
      threadId: pricingCreated.thread.id,
    });
    expect(deletedThread).toMatchObject({
      action: "delete",
      databaseId: t.databaseId,
      deleted: true,
      threadId: pricingCreated.thread.id,
    });
    expect(deletedThread.action === "delete" && (deletedThread.deletedChildren ?? 0)).toBe(3); // reply2 + 2 thread reactions
    expect(await t.readDoc(`${RESERVED_COMMENTS_COLLECTION}/${pricingCreated.thread.id}`)).toBeNull();
    expect(
      await t.readDoc(`${RESERVED_COMMENTS_COLLECTION}/${pricingCreated.thread.id}/replies/${reply2.reply.id}`),
    ).toBeNull();
    expect(
      await t.readDoc(`${RESERVED_COMMENTS_COLLECTION}/${pricingCreated.thread.id}/reactions/${t.member.uid}`),
    ).toBeNull();

    // Missing thread get / reply return NOT_FOUND cleanly
    expect(
      await failure(
        t.backend.commentsManage(t.reader, {
          databaseId: t.databaseId,
          action: "get",
          threadId: "nonexistent",
        }),
      ),
    ).toMatchObject({ code: "NOT_FOUND" });
    expect(
      await failure(
        t.backend.commentsManage(ownerAgent, {
          databaseId: t.databaseId,
          action: "reply",
          threadId: "nonexistent",
          body: "Should not create orphan",
        }),
      ),
    ).toMatchObject({ code: "NOT_FOUND" });
  });

  it("enforces named-agent Security Rules, delete ownership, and flamingo:pages page-access gating", { timeout: 15_000 }, async () => {
    const t = await setup("comments-manage-security", { owner: "Alice", member: "Bob" });
    const ownerAgent = asNamedAgent(t.owner, "Release Bot", "release-bot");
    const peerNamedAgent = asNamedAgent(t.member, "Triage Bot", "triage-bot");
    const peerGenericAgent = asNamedAgent(t.member, "flamingo-cli", "flamingo-cli");

    await t.backend.pagesManage(t.owner, {
      databaseId: t.databaseId,
      action: "create",
      route: "/",
      title: "Public Home",
      body: "<h1>Public</h1>",
    });
    await t.backend.pagesManage(t.owner, {
      databaseId: t.databaseId,
      action: "create",
      route: "/secret",
      title: "Secret Roadmap",
      body: "<h1>Secret</h1>",
    });

    // 1. Plain member (no surface, no named agent) & generic CLI placeholder CANNOT create comments
    expect(
      await failure(
        t.backend.commentsManage(t.member, {
          databaseId: t.databaseId,
          action: "create",
          route: "/",
          body: "Blocked plain member",
        }),
      ),
    ).toMatchObject({ code: "RULE_DENIED" });
    expect(
      await failure(
        t.backend.commentsManage(peerGenericAgent, {
          databaseId: t.databaseId,
          action: "create",
          route: "/",
          body: "Blocked generic agent",
        }),
      ),
    ).toMatchObject({ code: "RULE_DENIED" });

    // Owner creates a thread on '/'; peer named agent replies on it
    const ownerThread = await t.backend.commentsManage(ownerAgent, {
      databaseId: t.databaseId,
      action: "create",
      route: "/",
      body: "Owner discussion",
    });
    if (ownerThread.action !== "create") throw new Error("expected create result");

    const peerReply = await t.backend.commentsManage(peerNamedAgent, {
      databaseId: t.databaseId,
      action: "reply",
      threadId: ownerThread.thread.id,
      body: "Peer named agent reply",
    });
    if (peerReply.action !== "reply") throw new Error("expected reply result");

    // Generic agent CANNOT reply or resolve
    expect(
      await failure(
        t.backend.commentsManage(peerGenericAgent, {
          databaseId: t.databaseId,
          action: "reply",
          threadId: ownerThread.thread.id,
          body: "Blocked generic reply",
        }),
      ),
    ).toMatchObject({ code: "RULE_DENIED" });
    expect(
      await failure(
        t.backend.commentsManage(peerGenericAgent, {
          databaseId: t.databaseId,
          action: "resolve",
          threadId: ownerThread.thread.id,
        }),
      ),
    ).toMatchObject({ code: "RULE_DENIED" });

    // 2. Non-owner named agent CANNOT delete owner's thread (and peerReply remains intact)
    expect(
      await failure(
        t.backend.commentsManage(peerNamedAgent, {
          databaseId: t.databaseId,
          action: "delete",
          threadId: ownerThread.thread.id,
        }),
      ),
    ).toMatchObject({ code: "RULE_DENIED" });
    expect(
      await t.readDoc(`${RESERVED_COMMENTS_COLLECTION}/${ownerThread.thread.id}/replies/${peerReply.reply.id}`),
    ).not.toBeNull();

    // Non-owner thread author CAN delete their own thread even when owner replied on it
    const peerThread = await t.backend.commentsManage(peerNamedAgent, {
      databaseId: t.databaseId,
      action: "create",
      route: "/",
      body: "Peer thread",
    });
    if (peerThread.action !== "create") throw new Error("expected create result");
    await t.backend.commentsManage(ownerAgent, {
      databaseId: t.databaseId,
      action: "reply",
      threadId: peerThread.thread.id,
      body: "Owner reply on peer thread",
    });
    const peerDeletedOwn = await t.backend.commentsManage(peerNamedAgent, {
      databaseId: t.databaseId,
      action: "delete",
      threadId: peerThread.thread.id,
    });
    expect(peerDeletedOwn).toMatchObject({
      action: "delete",
      deleted: true,
      threadId: peerThread.thread.id,
    });
    expect(await t.readDoc(`${RESERVED_COMMENTS_COLLECTION}/${peerThread.thread.id}`)).toBeNull();

    // 3. Page-access gating: restrict `/secret` to owners while `/` stays readable by org members
    await t.dbStub.rulesApply(t.owner, {
      rules: `
function isOwner() {
  return request.auth != null && request.auth.token.flamingo.is_owner == true;
}
match /flamingo:pages/{pageId} {
  allow get: if isOwner() || resource.data.route == "/";
}
      `.trim(),
    });

    const secretThread = await t.backend.commentsManage(ownerAgent, {
      databaseId: t.databaseId,
      action: "create",
      route: "/secret",
      body: "Owner-only secret feedback",
    });
    if (secretThread.action !== "create") throw new Error("expected create result");

    // Non-owner unfiltered `list` fails ("rules are not filters"), while `route: "/"` succeeds with replyCount!
    expect(
      await failure(
        t.backend.commentsManage(peerNamedAgent, {
          databaseId: t.databaseId,
          action: "list",
        }),
      ),
    ).toMatchObject({ code: "RULE_DENIED" });

    const publicList = await t.backend.commentsManage(peerNamedAgent, {
      databaseId: t.databaseId,
      action: "list",
      route: "/",
    });
    expect(publicList.action).toBe("list");
    if (publicList.action !== "list") throw new Error("expected list result");
    expect(publicList.threads.map((th) => th.id)).toEqual([ownerThread.thread.id]);
    expect(publicList.threads[0]?.replyCount).toBe(1);

    // Non-owner cannot get, create, reply, or resolve on `/secret`
    expect(
      await failure(
        t.backend.commentsManage(peerNamedAgent, {
          databaseId: t.databaseId,
          action: "get",
          threadId: secretThread.thread.id,
        }),
      ),
    ).toMatchObject({ code: "RULE_DENIED" });
    expect(
      await failure(
        t.backend.commentsManage(peerNamedAgent, {
          databaseId: t.databaseId,
          action: "create",
          route: "/secret",
          body: "Unauthorized secret comment",
        }),
      ),
    ).toMatchObject({ code: "RULE_DENIED" });
    expect(
      await failure(
        t.backend.commentsManage(peerNamedAgent, {
          databaseId: t.databaseId,
          action: "reply",
          threadId: secretThread.thread.id,
          body: "Unauthorized secret reply",
        }),
      ),
    ).toMatchObject({ code: "RULE_DENIED" });
    expect(
      await failure(
        t.backend.commentsManage(peerNamedAgent, {
          databaseId: t.databaseId,
          action: "resolve",
          threadId: secretThread.thread.id,
        }),
      ),
    ).toMatchObject({ code: "RULE_DENIED" });

    // Owner still has full access to both `/` and `/secret`
    const ownerAll = await t.backend.commentsManage(ownerAgent, {
      databaseId: t.databaseId,
      action: "list",
      status: "all",
    });
    if (ownerAll.action !== "list") throw new Error("expected list result");
    expect(new Set(ownerAll.threads.map((th) => th.id))).toEqual(
      new Set([ownerThread.thread.id, secretThread.thread.id]),
    );
  });
});
