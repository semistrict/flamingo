import { describe, expect, it } from "vitest";
import {
  createId,
  doNames,
  InboxEventKindSchema,
  RESERVED_COMMENTS_COLLECTION,
  RESERVED_PAGES_COLLECTION,
  sanitizeInboxHref,
  type AuthContext,
  type RecordEnvelope,
} from "@flamingo/protocol";
import { env } from "./env.ts";
import { setup } from "./code-setup.ts";

function asShellComments(auth: AuthContext): AuthContext {
  return { ...auth, surface: "comments" };
}

async function seedUserProfile(input: {
  userId: string;
  displayName: string;
  email: string;
}): Promise<void> {
  await env.USER_DO.getByName(doNames.user(input.userId)).upsertUser({
    userId: input.userId,
    displayName: input.displayName,
    email: input.email,
  });
}

describe("Wave 18A: Real-Time Comments → Console Inbox Notifications", () => {
  it("validates comment inbox event kinds and deep-link hrefs", () => {
    for (const kind of ["comment.create", "comment.reply", "comment.mention", "comment.resolve"] as const) {
      expect(InboxEventKindSchema.parse(kind)).toBe(kind);
    }

    const deepHref = "/sites/org_1/db_1/pricing#fl-comment=rec_abc123";
    expect(sanitizeInboxHref(deepHref)).toBe(deepHref);
    expect(sanitizeInboxHref("//evil.example/sites/org_1/db_1#fl-comment=rec_1")).toBeNull();
  });

  it("emits comment.create, @mention fanout without duplicates, comment.reply, comment.resolve, and skips reactions/deletes", async () => {
    const t = await setup("comments-inbox", { owner: "Owner", member: "Alice" });
    const orgId = t.owner.orgId;
    const ownerUid = t.owner.uid!;
    const aliceUid = t.member.uid!;
    const bobUid = createId("user");
    const charlieUid = createId("user");

    // Register Bob and Charlie as org members and database stakeholders
    for (const uid of [bobUid, charlieUid]) {
      await env.MEMBER_DO.getByName(doNames.member(orgId, uid)).upsertMember({
        orgId,
        principalId: uid,
        principalType: "user",
        roles: ["member"],
        dbGrants: ["*"],
      });
    }
    await t.dbStub.setPrincipalRoles(t.owner, aliceUid, ["editor"]);
    await t.dbStub.setPrincipalRoles(t.owner, bobUid, ["editor"]);
    await t.dbStub.setPrincipalRoles(t.owner, charlieUid, ["editor"]);

    // Seed UserDO profiles (leave Owner without a UserDO row to verify missing-profile resilience)
    await seedUserProfile({ userId: aliceUid, displayName: "Alice", email: "alice@acme.test" });
    await seedUserProfile({ userId: bobUid, displayName: "Bob", email: "bob.builder@acme.test" });
    await seedUserProfile({ userId: charlieUid, displayName: "Charles Xavier", email: "charlie@acme.test" });

    // Publish hosted pages so non-owner comments pass Security Rules
    await t.dbStub.createRecord(t.owner, RESERVED_PAGES_COLLECTION, {
      route: "/pricing",
      contentType: "text/html",
      html: "<!doctype html><html><body><h1>Pricing</h1></body></html>",
    });

    const ownerMember = env.MEMBER_DO.getByName(doNames.member(orgId, ownerUid));
    const aliceMember = env.MEMBER_DO.getByName(doNames.member(orgId, aliceUid));
    const bobMember = env.MEMBER_DO.getByName(doNames.member(orgId, bobUid));
    const charlieMember = env.MEMBER_DO.getByName(doNames.member(orgId, charlieUid));

    const aliceAuth = asShellComments(t.member);
    const bobAuth = asShellComments({
      ...t.member,
      uid: bobUid,
      member: { id: `mem_${orgId}:${bobUid}`, roles: ["member"], dbGrants: ["*"] },
      claims: { name: "Bob" },
    });
    const ownerAuth = asShellComments(t.owner);

    // Clear initial role/page events before testing comment notifications
    for (const stub of [ownerMember, aliceMember, bobMember, charlieMember]) {
      await stub.markInboxRead({ all: true });
    }

    // 1. Alice creates a comment thread without mentions -> owner receives unread comment.create with deep-link
    const thread1 = (await t.dbStub.createRecord(aliceAuth, RESERVED_COMMENTS_COLLECTION, {
      route: "/pricing",
      status: "open",
      anchor: { type: "page" },
      body: "Can we clarify annual billing?",
      author: { $actor: "caller" },
      resolvedBy: null,
      resolvedAt: null,
    })) as unknown as RecordEnvelope;

    const expectedHref1 = `/sites/${encodeURIComponent(orgId)}/${encodeURIComponent(t.databaseId)}/pricing#fl-comment=${encodeURIComponent(thread1.id)}`;
    const ownerUnreadAfterCreate = await ownerMember.queryInbox({ filter: "unread" });
    const createEv = ownerUnreadAfterCreate.events.find((e) => e.kind === "comment.create");
    expect(createEv).toBeDefined();
    expect(createEv).toMatchObject({
      kind: "comment.create",
      databaseId: t.databaseId,
      href: expectedHref1,
      readAt: null,
    });
    expect(createEv?.body).toContain("Can we clarify annual billing?");

    // 2. Alice creates a thread mentioning @bob (displayName) and @charlie (email local-part) and @alice (self, ignored)
    const thread2 = (await t.dbStub.createRecord(aliceAuth, RESERVED_COMMENTS_COLLECTION, {
      route: "/pricing",
      status: "open",
      anchor: { type: "page" },
      body: "Hey @bob and @charlie (cc @alice) please check the enterprise tier",
      author: { $actor: "caller" },
      resolvedBy: null,
      resolvedAt: null,
    })) as unknown as RecordEnvelope;

    const expectedHref2 = `/sites/${encodeURIComponent(orgId)}/${encodeURIComponent(t.databaseId)}/pricing#fl-comment=${encodeURIComponent(thread2.id)}`;

    // Bob gets unread comment.mention and NO duplicate comment.create for thread2
    const bobAllAfterMention = await bobMember.queryInbox({ filter: "all" });
    const bobThread2Events = bobAllAfterMention.events.filter(
      (e) => e.details?.threadId === thread2.id,
    );
    expect(bobThread2Events).toHaveLength(1);
    expect(bobThread2Events[0]).toMatchObject({
      kind: "comment.mention",
      href: expectedHref2,
      readAt: null,
    });

    // Charlie matched by email local-part ("charlie" from "charlie@acme.test") gets unread comment.mention only
    const charlieAllAfterMention = await charlieMember.queryInbox({ filter: "all" });
    const charlieThread2Events = charlieAllAfterMention.events.filter(
      (e) => e.details?.threadId === thread2.id,
    );
    expect(charlieThread2Events).toHaveLength(1);
    expect(charlieThread2Events[0]).toMatchObject({
      kind: "comment.mention",
      href: expectedHref2,
      readAt: null,
    });

    // Alice (acting user) does NOT receive an unread self-mention
    const aliceUnreadAfterSelfMention = await aliceMember.queryInbox({ filter: "unread" });
    expect(aliceUnreadAfterSelfMention.events.some((e) => e.kind === "comment.mention")).toBe(false);

    // 3. Bob replies to Alice's thread1 (and mentions @charlie) -> Alice gets unread comment.reply, Charlie gets unread comment.mention
    await aliceMember.markInboxRead({ all: true });
    await charlieMember.markInboxRead({ all: true });

    const reply1 = (await t.dbStub.createRecord(
      bobAuth,
      `${RESERVED_COMMENTS_COLLECTION}/${thread1.id}/replies`,
      {
        body: "Good catch — @charlie can confirm the annual discount.",
        author: { $actor: "caller" },
      },
    )) as unknown as RecordEnvelope;

    const aliceUnreadAfterReply = await aliceMember.queryInbox({ filter: "unread" });
    const replyEv = aliceUnreadAfterReply.events.find((e) => e.kind === "comment.reply");
    expect(replyEv).toBeDefined();
    expect(replyEv).toMatchObject({
      kind: "comment.reply",
      databaseId: t.databaseId,
      href: expectedHref1,
      readAt: null,
    });
    expect(replyEv?.details).toMatchObject({ threadId: thread1.id, replyId: reply1.id });

    const charlieUnreadAfterReply = await charlieMember.queryInbox({ filter: "unread" });
    const charlieReplyEvents = charlieUnreadAfterReply.events.filter(
      (e) => e.details?.replyId === reply1.id,
    );
    expect(charlieReplyEvents).toHaveLength(1);
    expect(charlieReplyEvents[0]).toMatchObject({
      kind: "comment.mention",
      href: expectedHref1,
      readAt: null,
    });

    // 4. Owner resolves Alice's thread1 -> Alice receives unread comment.resolve with deep-link
    await aliceMember.markInboxRead({ all: true });
    await t.dbStub.updateRecord(ownerAuth, `${RESERVED_COMMENTS_COLLECTION}/${thread1.id}`, {
      status: "resolved",
      resolvedBy: { $actor: "caller" },
      resolvedAt: { $serverTimestamp: true },
    });

    const aliceUnreadAfterResolve = await aliceMember.queryInbox({ filter: "unread" });
    const resolveEv = aliceUnreadAfterResolve.events.find((e) => e.kind === "comment.resolve");
    expect(resolveEv).toBeDefined();
    expect(resolveEv).toMatchObject({
      kind: "comment.resolve",
      databaseId: t.databaseId,
      href: expectedHref1,
      readAt: null,
    });

    // 5. Emoji reactions on thread and reply do NOT emit any Inbox events
    const seqBeforeReactions = {
      owner: (await ownerMember.getWorkspaceState()).inboxLastSeq,
      alice: (await aliceMember.getWorkspaceState()).inboxLastSeq,
      bob: (await bobMember.getWorkspaceState()).inboxLastSeq,
    };

    await t.dbStub.createRecord(
      ownerAuth,
      `${RESERVED_COMMENTS_COLLECTION}/${thread1.id}/reactions`,
      { emojis: ["👍", "🔥"] },
      { id: ownerUid },
    );
    await t.dbStub.createRecord(
      aliceAuth,
      `${RESERVED_COMMENTS_COLLECTION}/${thread1.id}/replies/${reply1.id}/reactions`,
      { emojis: ["🎉"] },
      { id: aliceUid },
    );

    expect((await ownerMember.getWorkspaceState()).inboxLastSeq).toBe(seqBeforeReactions.owner);
    expect((await aliceMember.getWorkspaceState()).inboxLastSeq).toBe(seqBeforeReactions.alice);
    expect((await bobMember.getWorkspaceState()).inboxLastSeq).toBe(seqBeforeReactions.bob);

    // 6. Deleting a reply does NOT emit noisy Inbox events
    await t.dbStub.deleteRecord(ownerAuth, `${RESERVED_COMMENTS_COLLECTION}/${thread1.id}/replies/${reply1.id}`);
    expect((await aliceMember.getWorkspaceState()).inboxLastSeq).toBe(seqBeforeReactions.alice);
    expect((await bobMember.getWorkspaceState()).inboxLastSeq).toBe(seqBeforeReactions.bob);
  });
});
