import { describe, expect, it } from "vitest";
import {
  FlamingoError,
  RESERVED_COMMENTS_COLLECTION,
  type AuthContext,
  type BatchOperation,
  type QueryResponse,
  type RecordEnvelope,
} from "@flamingo/protocol";
import {
  deleteCommentSubtree,
  listCommentSubtree,
  normalizeCommentRoute,
  type CommentDatabaseStub,
} from "../src/comments-shared.ts";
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
    expect(resolved.thread.resolvedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
    expect(Number.isNaN(Date.parse(resolved.thread.resolvedAt!))).toBe(false);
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

    // Non-owner thread author CANNOT delete their thread when another member has replied (refused BEFORE deleting parent — zero orphans!)
    const peerThread = await t.backend.commentsManage(peerNamedAgent, {
      databaseId: t.databaseId,
      action: "create",
      route: "/",
      body: "Peer thread",
    });
    if (peerThread.action !== "create") throw new Error("expected create result");
    const ownerReplyOnPeer = await t.backend.commentsManage(ownerAgent, {
      databaseId: t.databaseId,
      action: "reply",
      threadId: peerThread.thread.id,
      body: "Owner reply on peer thread",
    });
    if (ownerReplyOnPeer.action !== "reply") throw new Error("expected reply result");
    expect(
      await failure(
        t.backend.commentsManage(peerNamedAgent, {
          databaseId: t.databaseId,
          action: "delete",
          threadId: peerThread.thread.id,
        }),
      ),
    ).toMatchObject({
      code: "RULE_DENIED",
      message: expect.stringContaining("replies or reactions from other members"),
    });
    // Both the parent thread AND owner's reply remain intact!
    expect(await t.readDoc(`${RESERVED_COMMENTS_COLLECTION}/${peerThread.thread.id}`)).not.toBeNull();
    expect(
      await t.readDoc(`${RESERVED_COMMENTS_COLLECTION}/${peerThread.thread.id}/replies/${ownerReplyOnPeer.reply.id}`),
    ).not.toBeNull();

    // Non-owner thread author CAN delete their own thread when all descendants belong to them (zero orphans)
    const soloPeerThread = await t.backend.commentsManage(peerNamedAgent, {
      databaseId: t.databaseId,
      action: "create",
      route: "/",
      body: "Solo peer thread",
    });
    if (soloPeerThread.action !== "create") throw new Error("expected create result");
    const soloPeerReply = await t.backend.commentsManage(peerNamedAgent, {
      databaseId: t.databaseId,
      action: "reply",
      threadId: soloPeerThread.thread.id,
      body: "Self follow-up",
    });
    if (soloPeerReply.action !== "reply") throw new Error("expected reply result");
    await t.dbStub.createRecord(
      asShellComments(t.member),
      `${RESERVED_COMMENTS_COLLECTION}/${soloPeerThread.thread.id}/reactions`,
      { emojis: ["✅"] },
      { id: t.member.uid! },
    );
    const peerDeletedOwn = await t.backend.commentsManage(peerNamedAgent, {
      databaseId: t.databaseId,
      action: "delete",
      threadId: soloPeerThread.thread.id,
    });
    expect(peerDeletedOwn).toMatchObject({
      action: "delete",
      deleted: true,
      threadId: soloPeerThread.thread.id,
      deletedChildren: 2,
    });
    expect(await t.readDoc(`${RESERVED_COMMENTS_COLLECTION}/${soloPeerThread.thread.id}`)).toBeNull();
    expect(
      await t.readDoc(`${RESERVED_COMMENTS_COLLECTION}/${soloPeerThread.thread.id}/replies/${soloPeerReply.reply.id}`),
    ).toBeNull();
    expect(
      await t.readDoc(`${RESERVED_COMMENTS_COLLECTION}/${soloPeerThread.thread.id}/reactions/${t.member.uid}`),
    ).toBeNull();

    // Owner CAN delete peerThread + owner's reply cleanly with zero orphans
    const ownerDeletedPeerThread = await t.backend.commentsManage(ownerAgent, {
      databaseId: t.databaseId,
      action: "delete",
      threadId: peerThread.thread.id,
    });
    expect(ownerDeletedPeerThread).toMatchObject({
      action: "delete",
      deleted: true,
      threadId: peerThread.thread.id,
      deletedChildren: 1,
    });
    expect(await t.readDoc(`${RESERVED_COMMENTS_COLLECTION}/${peerThread.thread.id}`)).toBeNull();
    expect(
      await t.readDoc(`${RESERVED_COMMENTS_COLLECTION}/${peerThread.thread.id}/replies/${ownerReplyOnPeer.reply.id}`),
    ).toBeNull();

    // 2b. Route normalization on direct DatabaseDO writes ensures `where: { route }` always matches
    const directTrailingSlash = (await t.dbStub.createRecord(asShellComments(t.owner), RESERVED_COMMENTS_COLLECTION, {
      route: "/index.html",
      status: "open",
      anchor: { type: "page" },
      body: "Created via shell on /index.html",
      author: { $actor: "caller" },
    })) as unknown as RecordEnvelope;
    expect(directTrailingSlash.data.route).toBe("/");
    const rootRouteList = await t.backend.commentsManage(ownerAgent, {
      databaseId: t.databaseId,
      action: "list",
      route: "/",
    });
    if (rootRouteList.action !== "list") throw new Error("expected list result");
    expect(rootRouteList.threads.map((th) => th.id)).toContain(directTrailingSlash.id);
    await t.backend.commentsManage(ownerAgent, {
      databaseId: t.databaseId,
      action: "delete",
      threadId: directTrailingSlash.id,
    });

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

  it("normalizes comment routes and enforces bounded subtree listing + deepest-first safe deletion", async () => {
    // Route normalization & safety validation
    expect(normalizeCommentRoute("/")).toBe("/");
    expect(normalizeCommentRoute("/index.html")).toBe("/");
    expect(normalizeCommentRoute("/index.html/")).toBe("/");
    expect(normalizeCommentRoute(" /pricing/ ")).toBe("/pricing");
    expect(normalizeCommentRoute("docs/api/")).toBe("/docs/api");
    for (const bad of ["/../secret", "/pricing//v2", "//evil.com", "/page?x=1", "/page#frag"]) {
      expect(() => normalizeCommentRoute(bad)).toThrow(/Invalid comment route/);
    }

    const fakeAuth: AuthContext = {
      orgId: "org_1",
      principalType: "user",
      uid: "usr_owner",
      issuer: null,
      member: { id: "mem_1", roles: ["member"], dbGrants: ["*"] },
      dbRoles: ["owner"],
      agent: null,
      session: null,
      claims: { name: "Owner" },
      scopes: ["*"],
    };

    const makeRec = (path: string, ownerId: string): RecordEnvelope => {
      const idx = path.lastIndexOf("/");
      return {
        id: path.slice(idx + 1),
        collection: path.slice(0, idx),
        path,
        version: 1,
        ownerId,
        sessionId: null,
        createdBy: null,
        updatedBy: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        data: {},
      };
    };

    const threadPath = `${RESERVED_COMMENTS_COLLECTION}/thr_1`;
    const replyPath = `${threadPath}/replies/rep_1`;
    const threadReactPath = `${threadPath}/reactions/usr_other`;
    const replyReactPath = `${replyPath}/reactions/usr_other`;

    const recordsByPath = new Map<string, RecordEnvelope>([
      [threadPath, makeRec(threadPath, "usr_owner")],
      [replyPath, makeRec(replyPath, "usr_other")],
      [threadReactPath, makeRec(threadReactPath, "usr_other")],
      [replyReactPath, makeRec(replyReactPath, "usr_other")],
    ]);

    // 1. Bounded listing sets `truncated: true` when nextCursor remains past maxPages
    const truncatedStub = {
      getRecord: async (_auth: AuthContext, path: string) => recordsByPath.get(path) ?? null,
      queryRecords: async (): Promise<QueryResponse> => ({
        records: [recordsByPath.get(threadPath)!],
        nextCursor: "cursor_more",
        ops: { read: 1, write: 0, delete: 0, quotaRemaining: 1000 },
      }),
      batch: async () => {
        throw new Error("batch must not be called when subtree is truncated");
      },
    } as unknown as CommentDatabaseStub;

    const bounded = await listCommentSubtree(truncatedStub, fakeAuth, RESERVED_COMMENTS_COLLECTION, 2);
    expect(bounded.truncated).toBe(true);
    expect(bounded.records).toHaveLength(2);

    // 2. deleteCommentSubtree refuses partial delete when listing is truncated
    expect(
      await failure(deleteCommentSubtree(truncatedStub, fakeAuth, threadPath, { isOwner: true, maxPages: 2 })),
    ).toMatchObject({ code: "SCAN_LIMIT_EXCEEDED" });

    // 3. deleteCommentSubtree deletes deepest-first and recovers cleanly from concurrent NOT_FOUND
    const seenBatches: string[][] = [];
    let simulatedRace = true;
    const raceStub = {
      getRecord: async (_auth: AuthContext, path: string) => recordsByPath.get(path) ?? null,
      queryRecords: async (): Promise<QueryResponse> => ({
        records: [...recordsByPath.values()],
        nextCursor: null,
        ops: { read: 4, write: 0, delete: 0, quotaRemaining: 1000 },
      }),
      batch: async (_auth: AuthContext, ops: BatchOperation[]) => {
        const paths = ops.map((o) => (o.op === "delete" ? o.path : ""));
        seenBatches.push(paths);
        if (simulatedRace) {
          simulatedRace = false;
          // Simulate concurrent deletion of replyReactPath before batch committed
          recordsByPath.delete(replyReactPath);
          throw new FlamingoError("NOT_FOUND", `Document '${replyReactPath}' not found.`);
        }
        for (const p of paths) {
          if (!recordsByPath.has(p)) throw new FlamingoError("NOT_FOUND", `Document '${p}' not found.`);
        }
        for (const p of paths) recordsByPath.delete(p);
        return { results: paths.map((p) => ({ deleted: true, path: p })) };
      },
    } as unknown as CommentDatabaseStub;

    const deleted = await deleteCommentSubtree(raceStub, fakeAuth, threadPath, { isOwner: true });
    // First attempt had deepest-first order: reply reactions → replies → thread reactions → parent LAST
    expect(seenBatches[0]).toEqual([replyReactPath, replyPath, threadReactPath, threadPath]);
    // Retry deleted all remaining records (including other users' records) in deepest-first order
    expect(seenBatches[1]).toEqual([replyPath, threadReactPath, threadPath]);
    expect(deleted).toEqual({ deletedCount: 3, deletedChildren: 2 });
    expect(recordsByPath.size).toBe(0);
  });
});
