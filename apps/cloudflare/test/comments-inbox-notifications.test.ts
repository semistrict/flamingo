import { describe, expect, it } from "vitest";
import {
  createId,
  doNames,
  InboxEventKindSchema,
  InboxNotifySchema,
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

async function registerOrgMember(orgId: string, uid: string): Promise<void> {
  await env.MEMBER_DO.getByName(doNames.member(orgId, uid)).upsertMember({
    orgId,
    principalId: uid,
    principalType: "user",
    roles: ["member"],
    dbGrants: ["*"],
  });
}

describe("Wave 18A: Real-Time Comments → Console Inbox Notifications", () => {
  it("validates comment inbox event kinds and hardens deep-link hrefs against open redirects (L4)", () => {
    for (const kind of ["comment.create", "comment.reply", "comment.mention", "comment.resolve"] as const) {
      expect(InboxEventKindSchema.parse(kind)).toBe(kind);
    }

    const deepHref = "/sites/org_1/db_1/pricing#fl-comment=rec_abc123";
    expect(sanitizeInboxHref(deepHref)).toBe(deepHref);
    expect(sanitizeInboxHref("//evil.example/sites/org_1/db_1#fl-comment=rec_1")).toBeNull();
    expect(sanitizeInboxHref("/\\evil.example")).toBeNull();
    expect(sanitizeInboxHref("/\\evil.example/sites/org_1/db_1#fl-comment=rec_1")).toBeNull();
    expect(InboxNotifySchema.safeParse({ title: "Redirect", href: "/\\evil.example" }).success).toBe(false);
    expect(InboxNotifySchema.safeParse({ title: "Safe", href: deepHref }).success).toBe(true);
  });

  it("emits comment.create, @mention fanout without duplicates, deduped comment.reply, comment.resolve, skips reactions/deletes, and excludes acting author (L2/L3/M2/M5)", async () => {
    const t = await setup("comments-inbox", { owner: "Owner", member: "Alice" });
    const orgId = t.owner.orgId;
    const ownerUid = t.owner.uid!;
    const aliceUid = t.member.uid!;
    const bobUid = createId("user");
    const charlieUid = createId("user");

    // Register Bob and Charlie as org members and database stakeholders
    for (const uid of [bobUid, charlieUid]) {
      await registerOrgMember(orgId, uid);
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
    const aliceSeqBeforeCreate = (await aliceMember.getWorkspaceState()).inboxLastSeq;

    // 1. Alice creates a comment thread without mentions -> owner receives unread comment.create; Alice gets NO own inbox row (L3)
    const thread1 = (await t.dbStub.createRecord(aliceAuth, RESERVED_COMMENTS_COLLECTION, {
      route: "/pricing",
      status: "open",
      anchor: { type: "page" },
      body: "Can we clarify annual billing?",
      author: { $actor: "caller" },
      resolvedBy: null,
      resolvedAt: null,
    })) as unknown as RecordEnvelope;
    await t.dbStub.flushPendingWork();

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

    // L3: Comment author does not receive their own comment.create inbox row (even read)
    expect((await aliceMember.getWorkspaceState()).inboxLastSeq).toBe(aliceSeqBeforeCreate);
    const aliceAllAfterCreate = await aliceMember.queryInbox({ filter: "all" });
    expect(aliceAllAfterCreate.events.some((e) => e.details?.threadId === thread1.id)).toBe(false);

    // 2. Alice creates a thread mentioning @bob, @charlie, @alice (self, ignored), plus >25 extra handles (L2 cap)
    const extraMentions = Array.from({ length: 30 }, (_, i) => `@ghost${i + 1}`).join(" ");
    const thread2 = (await t.dbStub.createRecord(aliceAuth, RESERVED_COMMENTS_COLLECTION, {
      route: "/pricing",
      status: "open",
      anchor: { type: "page" },
      body: `Hey @bob and @charlie (cc @alice) please check the enterprise tier ${extraMentions}`,
      author: { $actor: "caller" },
      resolvedBy: null,
      resolvedAt: null,
    })) as unknown as RecordEnvelope;
    await t.dbStub.flushPendingWork();

    const expectedHref2 = `/sites/${encodeURIComponent(orgId)}/${encodeURIComponent(t.databaseId)}/pricing#fl-comment=${encodeURIComponent(thread2.id)}`;

    // Bob gets unread comment.mention and NO duplicate comment.create for thread2, with details.mentions capped at 25 (L2)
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
    expect(Array.isArray(bobThread2Events[0]?.details?.mentions)).toBe(true);
    expect((bobThread2Events[0]?.details?.mentions as string[]).length).toBe(25);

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

    // Alice (acting user) does NOT receive a self-mention or own comment.create
    const aliceAllAfterSelfMention = await aliceMember.queryInbox({ filter: "all" });
    expect(aliceAllAfterSelfMention.events.some((e) => e.details?.threadId === thread2.id)).toBe(false);

    // 3. Bob replies twice to Alice's thread1 -> Alice gets deduped comment.reply (repeatCount 2), Charlie gets mention, Bob gets NO own reply row (L3/M5)
    await aliceMember.markInboxRead({ all: true });
    await charlieMember.markInboxRead({ all: true });
    const bobSeqBeforeReply = (await bobMember.getWorkspaceState()).inboxLastSeq;

    const reply1 = (await t.dbStub.createRecord(
      bobAuth,
      `${RESERVED_COMMENTS_COLLECTION}/${thread1.id}/replies`,
      {
        body: "Good catch — @charlie can confirm the annual discount.",
        author: { $actor: "caller" },
      },
    )) as unknown as RecordEnvelope;
    await t.dbStub.flushPendingWork();

    const reply2 = (await t.dbStub.createRecord(
      bobAuth,
      `${RESERVED_COMMENTS_COLLECTION}/${thread1.id}/replies`,
      {
        body: "Also let's check quarterly billing.",
        author: { $actor: "caller" },
      },
    )) as unknown as RecordEnvelope;
    await t.dbStub.flushPendingWork();

    // L3: Bob does not receive his own comment.reply inbox rows
    expect((await bobMember.getWorkspaceState()).inboxLastSeq).toBe(bobSeqBeforeReply);

    // M5: Alice's burst replies on thread1 collapse via dedupeKey `comment-reply:${threadId}`
    const aliceUnreadAfterReply = await aliceMember.queryInbox({ filter: "unread" });
    const replyEvents = aliceUnreadAfterReply.events.filter((e) => e.kind === "comment.reply");
    expect(replyEvents).toHaveLength(1);
    expect(replyEvents[0]).toMatchObject({
      kind: "comment.reply",
      databaseId: t.databaseId,
      href: expectedHref1,
      readAt: null,
      repeatCount: 2,
    });
    expect(replyEvents[0]?.details).toMatchObject({ threadId: thread1.id, replyId: reply2.id });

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
    await t.dbStub.flushPendingWork();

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
    await t.dbStub.flushPendingWork();

    expect((await ownerMember.getWorkspaceState()).inboxLastSeq).toBe(seqBeforeReactions.owner);
    expect((await aliceMember.getWorkspaceState()).inboxLastSeq).toBe(seqBeforeReactions.alice);
    expect((await bobMember.getWorkspaceState()).inboxLastSeq).toBe(seqBeforeReactions.bob);

    // 6. Deleting a reply does NOT emit noisy Inbox events
    await t.dbStub.deleteRecord(ownerAuth, `${RESERVED_COMMENTS_COLLECTION}/${thread1.id}/replies/${reply1.id}`);
    await t.dbStub.flushPendingWork();
    expect((await aliceMember.getWorkspaceState()).inboxLastSeq).toBe(seqBeforeReactions.alice);
    expect((await bobMember.getWorkspaceState()).inboxLastSeq).toBe(seqBeforeReactions.bob);
  });

  it("blocks comment, mention, reply, and resolve notifications when recipient cannot read the flamingo:pages route (H1)", async () => {
    const t = await setup("comments-h1", { owner: "Owner", member: "Bob" });
    const orgId = t.owner.orgId;
    const bobUid = t.member.uid!;
    const coOwnerUid = createId("user");

    await registerOrgMember(orgId, coOwnerUid);
    await t.dbStub.setPrincipalRoles(t.owner, bobUid, ["editor"]);
    await t.dbStub.setPrincipalRoles(t.owner, coOwnerUid, ["owner"]);

    await seedUserProfile({ userId: bobUid, displayName: "Bob", email: "bob@acme.test" });
    await seedUserProfile({ userId: coOwnerUid, displayName: "CoOwner", email: "coowner@acme.test" });

    // Owner-only page rule for /secret (while /public remains readable)
    await t.dbStub.rulesApply(t.owner, {
      rules: `
function isOwner() {
  return request.auth != null && request.auth.token.flamingo.is_owner == true;
}
match /flamingo:pages/{pageId} {
  allow get: if isOwner() || resource.data.route == "/public";
}
      `.trim(),
    });
    await t.dbStub.createRecord(t.owner, RESERVED_PAGES_COLLECTION, {
      route: "/secret",
      contentType: "text/html",
      html: "<!doctype html><html><body><h1>Executive Financials</h1></body></html>",
    });

    const bobMember = env.MEMBER_DO.getByName(doNames.member(orgId, bobUid));
    const coOwnerMember = env.MEMBER_DO.getByName(doNames.member(orgId, coOwnerUid));
    await bobMember.markInboxRead({ all: true });
    await coOwnerMember.markInboxRead({ all: true });
    const bobSeqBefore = (await bobMember.getWorkspaceState()).inboxLastSeq;

    const ownerAuth = asShellComments(t.owner);

    // Owner creates, replies, and resolves a thread on /secret mentioning @bob and @coowner
    const secretThread = (await t.dbStub.createRecord(ownerAuth, RESERVED_COMMENTS_COLLECTION, {
      route: "/secret",
      status: "open",
      anchor: { type: "page" },
      body: "Confidential Q4 numbers — @bob @coowner",
      author: { $actor: "caller" },
      resolvedBy: null,
      resolvedAt: null,
    })) as unknown as RecordEnvelope;
    await t.dbStub.flushPendingWork();

    await t.dbStub.createRecord(ownerAuth, `${RESERVED_COMMENTS_COLLECTION}/${secretThread.id}/replies`, {
      body: "Follow-up on secret board deck @bob",
      author: { $actor: "caller" },
    });
    await t.dbStub.flushPendingWork();

    await t.dbStub.updateRecord(ownerAuth, `${RESERVED_COMMENTS_COLLECTION}/${secretThread.id}`, {
      status: "resolved",
      resolvedBy: { $actor: "caller" },
      resolvedAt: { $serverTimestamp: true },
    });
    await t.dbStub.flushPendingWork();

    // Non-owner Bob cannot read /secret -> MUST receive ZERO comment notifications
    expect((await bobMember.getWorkspaceState()).inboxLastSeq).toBe(bobSeqBefore);
    const bobAll = await bobMember.queryInbox({ filter: "all" });
    expect(bobAll.events.filter((e) => e.kind.startsWith("comment."))).toHaveLength(0);

    // Authorized co-owner DOES receive comment.mention and comment.resolve for /secret
    const coOwnerAll = await coOwnerMember.queryInbox({ filter: "all" });
    const coOwnerCommentKinds = coOwnerAll.events
      .filter((e) => e.details?.threadId === secretThread.id)
      .map((e) => e.kind);
    expect(coOwnerCommentKinds).toContain("comment.mention");
    expect(coOwnerCommentKinds).toContain("comment.resolve");
  });

  it("stops comment.reply, comment.mention, and comment.resolve delivery after a member's database role is revoked (H2)", async () => {
    const t = await setup("comments-h2", { owner: "Owner", member: "Alice" });
    const orgId = t.owner.orgId;
    const aliceUid = t.member.uid!;
    const bobUid = createId("user");

    await registerOrgMember(orgId, bobUid);
    await t.dbStub.setPrincipalRoles(t.owner, aliceUid, ["editor"]);
    await t.dbStub.setPrincipalRoles(t.owner, bobUid, ["editor"]);

    await seedUserProfile({ userId: aliceUid, displayName: "Alice", email: "alice@acme.test" });
    await seedUserProfile({ userId: bobUid, displayName: "Bob", email: "bob@acme.test" });

    await t.dbStub.createRecord(t.owner, RESERVED_PAGES_COLLECTION, {
      route: "/pricing",
      contentType: "text/html",
      html: "<!doctype html><html><body><h1>Pricing</h1></body></html>",
    });

    const aliceAuth = asShellComments(t.member);
    const bobAuth = asShellComments({
      ...t.member,
      uid: bobUid,
      member: { id: `mem_${orgId}:${bobUid}`, roles: ["member"], dbGrants: ["*"] },
      claims: { name: "Bob" },
    });
    const ownerAuth = asShellComments(t.owner);

    // Alice authors a thread while she is an active stakeholder
    const thread = (await t.dbStub.createRecord(aliceAuth, RESERVED_COMMENTS_COLLECTION, {
      route: "/pricing",
      status: "open",
      anchor: { type: "page" },
      body: "Initial question from Alice",
      author: { $actor: "caller" },
      resolvedBy: null,
      resolvedAt: null,
    })) as unknown as RecordEnvelope;
    await t.dbStub.flushPendingWork();

    // Owner revokes Alice's database roles completely
    await t.dbStub.setPrincipalRoles(t.owner, aliceUid, []);
    const aliceMember = env.MEMBER_DO.getByName(doNames.member(orgId, aliceUid));
    await aliceMember.markInboxRead({ all: true });
    const aliceSeqAfterRevoke = (await aliceMember.getWorkspaceState()).inboxLastSeq;

    // Bob replies to Alice's thread and explicitly mentions @alice
    await t.dbStub.createRecord(bobAuth, `${RESERVED_COMMENTS_COLLECTION}/${thread.id}/replies`, {
      body: "Replying to @alice on her old thread",
      author: { $actor: "caller" },
    });
    await t.dbStub.flushPendingWork();

    // Bob also creates a new thread mentioning @alice
    await t.dbStub.createRecord(bobAuth, RESERVED_COMMENTS_COLLECTION, {
      route: "/pricing",
      status: "open",
      anchor: { type: "page" },
      body: "Pinging @alice on a brand new thread",
      author: { $actor: "caller" },
      resolvedBy: null,
      resolvedAt: null,
    });
    await t.dbStub.flushPendingWork();

    // Owner resolves Alice's old thread
    await t.dbStub.updateRecord(ownerAuth, `${RESERVED_COMMENTS_COLLECTION}/${thread.id}`, {
      status: "resolved",
      resolvedBy: { $actor: "caller" },
      resolvedAt: { $serverTimestamp: true },
    });
    await t.dbStub.flushPendingWork();

    // Revoked Alice MUST receive ZERO comment notifications
    expect((await aliceMember.getWorkspaceState()).inboxLastSeq).toBe(aliceSeqAfterRevoke);
    const aliceUnread = await aliceMember.queryInbox({ filter: "unread" });
    expect(aliceUnread.events.filter((e) => e.kind.startsWith("comment."))).toHaveLength(0);
  });

  it("does not re-emit comment.resolve when editing an already-resolved thread (H3)", async () => {
    const t = await setup("comments-h3", { owner: "Owner", member: "Alice" });
    const orgId = t.owner.orgId;
    const aliceUid = t.member.uid!;

    await t.dbStub.setPrincipalRoles(t.owner, aliceUid, ["editor"]);
    await t.dbStub.createRecord(t.owner, RESERVED_PAGES_COLLECTION, {
      route: "/pricing",
      contentType: "text/html",
      html: "<!doctype html><html><body><h1>Pricing</h1></body></html>",
    });

    const aliceAuth = asShellComments(t.member);
    const ownerAuth = asShellComments(t.owner);
    const aliceMember = env.MEMBER_DO.getByName(doNames.member(orgId, aliceUid));

    const thread = (await t.dbStub.createRecord(aliceAuth, RESERVED_COMMENTS_COLLECTION, {
      route: "/pricing",
      status: "open",
      anchor: { type: "page" },
      body: "Fix typo in headline",
      author: { $actor: "caller" },
      resolvedBy: null,
      resolvedAt: null,
    })) as unknown as RecordEnvelope;
    await t.dbStub.flushPendingWork();
    await aliceMember.markInboxRead({ all: true });

    // First transition open -> resolved emits exactly one comment.resolve
    await t.dbStub.updateRecord(ownerAuth, `${RESERVED_COMMENTS_COLLECTION}/${thread.id}`, {
      status: "resolved",
      resolvedBy: { $actor: "caller" },
      resolvedAt: { $serverTimestamp: true },
    });
    await t.dbStub.flushPendingWork();

    const afterFirstResolve = await aliceMember.queryInbox({ filter: "unread" });
    expect(afterFirstResolve.events.filter((e) => e.kind === "comment.resolve")).toHaveLength(1);
    const seqAfterFirstResolve = (await aliceMember.getWorkspaceState()).inboxLastSeq;

    // Subsequent edit on the already-resolved thread (by author or owner) MUST NOT re-fire comment.resolve
    const ownerMember = env.MEMBER_DO.getByName(doNames.member(orgId, t.owner.uid!));
    const ownerSeqAfterFirstResolve = (await ownerMember.getWorkspaceState()).inboxLastSeq;

    await t.dbStub.updateRecord(aliceAuth, `${RESERVED_COMMENTS_COLLECTION}/${thread.id}`, {
      body: "Fix typo in headline (archived note)",
    });
    await t.dbStub.flushPendingWork();

    await t.dbStub.updateRecord(ownerAuth, `${RESERVED_COMMENTS_COLLECTION}/${thread.id}`, {
      status: "resolved",
      resolvedBy: { $actor: "caller" },
      resolvedAt: { $serverTimestamp: true },
    });
    await t.dbStub.flushPendingWork();

    expect((await ownerMember.getWorkspaceState()).inboxLastSeq).toBe(ownerSeqAfterFirstResolve);
    expect((await aliceMember.getWorkspaceState()).inboxLastSeq).toBe(seqAfterFirstResolve);
    const afterSecondEdit = await aliceMember.queryInbox({ filter: "all" });
    expect(afterSecondEdit.events.filter((e) => e.kind === "comment.resolve")).toHaveLength(1);
  });

  it("delivers comment notifications for every thread created in a batch (M1)", async () => {
    const t = await setup("comments-m1", { owner: "Owner", member: "Alice" });
    const orgId = t.owner.orgId;
    const ownerUid = t.owner.uid!;
    const aliceUid = t.member.uid!;

    await t.dbStub.setPrincipalRoles(t.owner, aliceUid, ["editor"]);
    await t.dbStub.createRecord(t.owner, RESERVED_PAGES_COLLECTION, {
      route: "/pricing",
      contentType: "text/html",
      html: "<!doctype html><html><body><h1>Pricing</h1></body></html>",
    });

    const ownerMember = env.MEMBER_DO.getByName(doNames.member(orgId, ownerUid));
    await ownerMember.markInboxRead({ all: true });

    const aliceAuth = asShellComments(t.member);
    const id1 = createId("record");
    const id2 = createId("record");

    await t.dbStub.batch(aliceAuth, [
      {
        op: "create",
        collection: RESERVED_COMMENTS_COLLECTION,
        id: id1,
        data: {
          route: "/pricing",
          status: "open",
          anchor: { type: "page" },
          body: "First batched comment thread",
          author: { $actor: "caller" },
          resolvedBy: null,
          resolvedAt: null,
        },
      },
      {
        op: "create",
        collection: RESERVED_COMMENTS_COLLECTION,
        id: id2,
        data: {
          route: "/pricing",
          status: "open",
          anchor: { type: "page" },
          body: "Second batched comment thread",
          author: { $actor: "caller" },
          resolvedBy: null,
          resolvedAt: null,
        },
      },
    ]);
    await t.dbStub.flushPendingWork();

    const ownerUnread = await ownerMember.queryInbox({ filter: "unread" });
    const createdThreadIds = ownerUnread.events
      .filter((e) => e.kind === "comment.create")
      .map((e) => e.details?.threadId);
    expect(createdThreadIds).toContain(id1);
    expect(createdThreadIds).toContain(id2);
  });
});
