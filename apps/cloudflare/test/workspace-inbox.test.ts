import { describe, expect, it } from "vitest";
import {
  createId,
  doNames,
  INBOX_EVENT_KINDS,
  InboxBulkKindsSchema,
  MAX_INBOX_BULK_KINDS,
  RESERVED_PAGES_COLLECTION,
  type AuthContext,
} from "@flamingo/protocol";
import { env } from "./env.ts";
import { INBOX_NOTIFICATION_KINDS, reportDatabaseActivity } from "../src/activity.ts";
import { buildFlamingoBackend } from "../src/backend.ts";
import {
  INBOX_CATEGORIES,
  kindsForInboxCategory,
  unreadCountForInboxCategory,
} from "../src/lib/inbox-categories.ts";
import {
  resolveInitialInboxState,
  shouldFetchInboxFirstPage,
} from "../src/components/inbox/use-inbox-feed.ts";
import { failure, setup } from "./code-setup.ts";

describe("Notion-style workspace views (starred, recents) and per-user inbox stream", () => {
  it("tracks per-user stars, opens, and org/user edits independently per member", async () => {
    const t = await setup("workspace-views");
    const orgId = t.owner.orgId;
    const ownerMember = env.MEMBER_DO.getByName(doNames.member(orgId, t.owner.uid!));
    const otherMember = env.MEMBER_DO.getByName(doNames.member(orgId, t.member.uid!));
    const orgStub = env.ORG_DO.getByName(doNames.org(orgId));

    // Create a second database owned by owner
    const db2 = await orgStub.createDatabase({ name: "Second App", ownerId: t.owner.uid! });

    // Owner stars db2; other member does NOT see it starred
    const starred = await t.backend.workspaceSetStarred(t.owner, { databaseId: db2.id, starred: true });
    expect(starred.starred).toBe(true);
    expect(starred.starredAt).toBeTruthy();
    expect((await otherMember.getDatabaseWorkspaceState(db2.id))?.starred ?? false).toBe(false);

    // Record opens on both databases with explicit timestamps so ordering is deterministic
    await ownerMember.recordDatabaseOpen({
      databaseId: t.databaseId,
      surface: "inspector",
      openedAt: "2026-12-17T10:00:00.000Z",
    });
    await ownerMember.recordDatabaseOpen({
      databaseId: db2.id,
      surface: "site",
      openedAt: "2026-12-17T11:00:00.000Z",
    });

    // Write a record in db1 so OrgDO.updatedAt & lastEditSummary update
    await t.dbStub.createRecord(t.owner, "tasks", { title: "Ship inbox" });

    const summary = await t.backend.orgWorkspace(t.owner);
    expect(summary.starred.map((s) => s.databaseId)).toEqual([db2.id]);
    expect(summary.recentlyOpened.map((r) => ({ id: r.databaseId, surface: r.lastOpenedSurface }))).toEqual([
      { id: db2.id, surface: "site" },
      { id: t.databaseId, surface: "inspector" },
    ]);

    const editedDb1 = summary.recentlyEdited.find((d) => d.databaseId === t.databaseId);
    expect(editedDb1?.lastEditSummary).toContain("tasks");
    expect(editedDb1?.editedByMeAt).toBeTruthy();

    // Unstarring removes from starred list while keeping open history
    await t.backend.workspaceSetStarred(t.owner, { databaseId: db2.id, starred: false });
    const afterUnstar = await t.backend.orgWorkspace(t.owner);
    expect(afterUnstar.starred).toEqual([]);
    expect(afterUnstar.recentlyOpened).toHaveLength(2);
  });

  it("delivers automatic inbox events with unread semantics, coalescing, muting, read/archive, and live watch", async () => {
    const t = await setup("workspace-inbox");
    const orgId = t.owner.orgId;
    const ownerMember = env.MEMBER_DO.getByName(doNames.member(orgId, t.owner.uid!));
    const otherMember = env.MEMBER_DO.getByName(doNames.member(orgId, t.member.uid!));

    // Grant role to member: arrives UNREAD in member's inbox!
    await t.dbStub.setPrincipalRoles(t.owner, t.member.uid!, ["editor"]);
    const memberUnread = await otherMember.queryInbox({ filter: "unread" });
    expect(memberUnread.unreadCount).toBe(1);
    expect(memberUnread.events[0]).toMatchObject({
      kind: "role.set",
      databaseId: t.databaseId,
      readAt: null,
    });

    // Low-level writes (`records.write` & `pages.publish`, even from an agent) update OrgDO
    // freshness ("Recently edited") and MemberDO ("Edited by me"), and create ZERO Inbox events.
    const ownerSeqBeforeWrites = (await ownerMember.getWorkspaceState()).inboxLastSeq;
    const memberSeqBeforeWrites = (await otherMember.getWorkspaceState()).inboxLastSeq;

    await t.dbStub.createRecord(t.owner, "tasks", { title: "Quiet write" });

    const agentAuth: AuthContext = {
      ...t.owner,
      actorAgent: { id: createId("agent"), name: "Claude", handle: "claude", kind: "coding" },
    };
    await t.dbStub.createRecord(agentAuth, RESERVED_PAGES_COLLECTION, {
      route: "/",
      contentType: "text/html",
      html: "<!doctype html><html><body>Hello</body></html>",
    });

    const orgMetaAfterPublish = await env.ORG_DO.getByName(doNames.org(orgId)).getDatabaseMeta(
      t.databaseId,
    );
    expect(orgMetaAfterPublish?.updatedAt).toBeTruthy();
    expect(orgMetaAfterPublish?.lastEditSummary).toContain("/");

    const ownerDbStateAfterWrites = await ownerMember.getDatabaseWorkspaceState(t.databaseId);
    expect(ownerDbStateAfterWrites?.lastEditedAt).toBeTruthy();

    expect((await ownerMember.getWorkspaceState()).inboxLastSeq).toBe(ownerSeqBeforeWrites);
    expect((await otherMember.getWorkspaceState()).inboxLastSeq).toBe(memberSeqBeforeWrites);

    // Human-worthy events (connection.manage, comment.mention, comment.reply) DO create Inbox events
    await reportDatabaseActivity(env, {
      orgId,
      databaseId: t.databaseId,
      databaseName: "Demo",
      kind: "connection.manage",
      title: "Approved GitHub connection",
      actor: { type: "user", id: t.member.uid!, name: "Member", source: "console" },
      recipientUserIds: [t.owner.uid!],
    });
    const ownerUnreadAfterConn = await ownerMember.queryInbox({ filter: "unread" });
    expect(ownerUnreadAfterConn.events.some((e) => e.kind === "connection.manage")).toBe(true);

    // Destructive / rollback events (`database.delete`, `checkpoint.rollback`) ONLY notify OTHER
    // stakeholders (never the acting user's own delete/rollback unless forceUnreadForUserIds includes them).
    await ownerMember.markInboxRead({ all: true });
    await otherMember.markInboxRead({ all: true });
    const ownerSeqBeforeRollback = (await ownerMember.getWorkspaceState()).inboxLastSeq;

    await reportDatabaseActivity(env, {
      orgId,
      databaseId: t.databaseId,
      databaseName: "Demo",
      kind: "checkpoint.rollback",
      title: "Rolled back to v1",
      actor: { type: "user", id: t.owner.uid!, name: "Owner", source: "console" },
      recipientUserIds: [t.owner.uid!, t.member.uid!],
    });
    expect((await ownerMember.getWorkspaceState()).inboxLastSeq).toBe(ownerSeqBeforeRollback);
    const memberUnreadAfterRollback = await otherMember.queryInbox({ filter: "unread" });
    expect(memberUnreadAfterRollback.events.some((e) => e.kind === "checkpoint.rollback")).toBe(
      true,
    );

    await reportDatabaseActivity(env, {
      orgId,
      databaseId: t.databaseId,
      databaseName: "Demo",
      kind: "database.delete",
      title: "Deleted Demo",
      actor: { type: "user", id: t.owner.uid!, name: "Owner", source: "console" },
      recipientUserIds: [t.owner.uid!, t.member.uid!],
      touchOrg: false,
      recordMemberEdit: false,
    });
    expect((await ownerMember.getWorkspaceState()).inboxLastSeq).toBe(ownerSeqBeforeRollback);
    const memberUnreadAfterDelete = await otherMember.queryInbox({ filter: "unread" });
    expect(memberUnreadAfterDelete.events.some((e) => e.kind === "database.delete")).toBe(true);

    // Verify exported INBOX_NOTIFICATION_KINDS matches the exact human-worthy allowlist
    expect([...INBOX_NOTIFICATION_KINDS].sort()).toEqual(
      [
        "checkpoint.rollback",
        "comment.create",
        "comment.mention",
        "comment.reply",
        "comment.resolve",
        "connection.manage",
        "database.delete",
        "notification",
        "role.set",
      ].sort(),
    );

    // Coalescing repeated notifications with the same dedupeKey increments repeatCount and keeps 1 row
    const first = await ownerMember.appendInboxEvent({
      kind: "records.write",
      databaseId: t.databaseId,
      databaseName: "Demo",
      title: "Updated tasks",
      dedupeKey: "burst-1",
      markRead: false,
    });
    const second = await ownerMember.appendInboxEvent({
      kind: "records.write",
      databaseId: t.databaseId,
      databaseName: "Demo",
      title: "Updated tasks",
      dedupeKey: "burst-1",
      markRead: false,
    });
    expect(second.repeatCount).toBe(2);
    expect(second.seq).toBeGreaterThan(first.seq);
    const allAfterBurst = await ownerMember.queryInbox({ filter: "all" });
    expect(allAfterBurst.events.filter((e) => e.kind === "records.write")).toHaveLength(1);

    // Muting a database marks automatic events read automatically, while explicit notifications stay unread
    await t.backend.workspaceSetMuted(t.owner, { databaseId: t.databaseId, muted: true });
    const mutedEvent = await ownerMember.appendInboxEvent({
      kind: "rules.apply",
      databaseId: t.databaseId,
      databaseName: "Demo",
      title: "Applied rules v2",
      markRead: false,
    });
    expect(mutedEvent.readAt).not.toBeNull();

    const directNotif = await t.backend.inboxNotify(t.owner, {
      title: "Approval needed",
      body: "Agent finished drafting the dashboard",
      databaseId: t.databaseId,
    });
    expect(directNotif.readAt).toBeNull();
    expect(directNotif.kind).toBe("notification");

    // Mark single event read, toggle unread, archive, and restore
    await t.backend.inboxMarkRead(t.owner, { eventId: directNotif.id });
    const afterRead = await t.backend.inboxQuery(t.owner, { filter: "unread" });
    expect(afterRead.events.some((e) => e.id === directNotif.id)).toBe(false);

    await t.backend.inboxArchive(t.owner, { eventId: directNotif.id, archived: true });
    const archivedList = await t.backend.inboxQuery(t.owner, { filter: "archived" });
    expect(archivedList.events.some((e) => e.id === directNotif.id)).toBe(true);

    // Mark all remaining unread as read
    const markedAll = await t.backend.inboxMarkRead(t.owner, { all: true });
    expect(markedAll.unreadCount).toBe(0);

    // Live watch wakes immediately when a new event is appended
    const beforeSeq = (await ownerMember.getWorkspaceState()).inboxLastSeq;
    const watchPromise = ownerMember.watchInbox({ afterSeq: beforeSeq, timeoutMs: 3_000 });
    await ownerMember.appendInboxEvent({
      kind: "notification",
      title: "Live ping",
      markRead: false,
    });
    const watched = await watchPromise;
    expect(watched.timedOut).toBe(false);
    expect(watched.events).toHaveLength(1);
    expect(watched.events[0]?.title).toBe("Live ping");
    expect(watched.unreadCount).toBe(1);

    // Non-admin member cannot send inbox notifications to another org member
    const memberBackend = buildFlamingoBackend(env, "https://flamingo.test");
    const err = await failure(
      memberBackend.inboxNotify(
        { ...t.member, scopes: ["org:read"] },
        { title: "Spoof", recipientUserId: t.owner.uid! },
      ),
    );
    expect(err.code).toBe("FORBIDDEN_SCOPE");
  });

  it("scopes markInboxRead and archiveInbox by kinds[] and databaseId without touching other categories or databases", async () => {
    const t = await setup("workspace-inbox-scoped-kinds");
    const orgId = t.owner.orgId;
    const ownerMember = env.MEMBER_DO.getByName(doNames.member(orgId, t.owner.uid!));

    const dbA = "db_scoped_a";
    const dbB = "db_scoped_b";

    // Seed unread events across multiple categories and databases
    const aMention = await ownerMember.appendInboxEvent({
      kind: "comment.mention",
      databaseId: dbA,
      databaseName: "Alpha",
      title: "Mention in Alpha",
      markRead: false,
    });
    const aReply = await ownerMember.appendInboxEvent({
      kind: "comment.reply",
      databaseId: dbA,
      databaseName: "Alpha",
      title: "Reply in Alpha",
      markRead: false,
    });
    const aPublish = await ownerMember.appendInboxEvent({
      kind: "pages.publish",
      databaseId: dbA,
      databaseName: "Alpha",
      title: "Publish in Alpha",
      markRead: false,
    });
    const bMention = await ownerMember.appendInboxEvent({
      kind: "comment.mention",
      databaseId: dbB,
      databaseName: "Beta",
      title: "Mention in Beta",
      markRead: false,
    });
    const bPublish = await ownerMember.appendInboxEvent({
      kind: "pages.publish",
      databaseId: dbB,
      databaseName: "Beta",
      title: "Publish in Beta",
      markRead: false,
    });

    // 1. Mark read scoped by kinds + databaseId (also verify deduplication of kinds)
    const markedCommentsA = await ownerMember.markInboxRead({
      all: true,
      databaseId: dbA,
      kinds: ["comment.mention", "comment.reply", "comment.mention"],
    });
    expect(markedCommentsA).toEqual({
      updated: 2,
      unreadCount: 3,
      unreadByKind: { "pages.publish": 1 },
    });

    const unreadAfterStep1 = await ownerMember.queryInbox({ filter: "unread" });
    expect(unreadAfterStep1.events.map((e) => e.id).sort()).toEqual(
      [aPublish.id, bMention.id, bPublish.id].sort(),
    );

    // 2. upToSeq with kinds (without databaseId) marks only matching kind <= upToSeq
    const markedUpToPublish = await ownerMember.markInboxRead({
      upToSeq: aPublish.seq,
      kinds: ["pages.publish"],
    });
    expect(markedUpToPublish).toEqual({
      updated: 1,
      unreadCount: 2,
      unreadByKind: { "comment.mention": 1, "pages.publish": 1 },
    });

    const unreadAfterStep2 = await ownerMember.queryInbox({ filter: "unread" });
    expect(unreadAfterStep2.events.map((e) => e.id).sort()).toEqual([bMention.id, bPublish.id].sort());

    // 3. Seed a read comment.mention in dbB too so archiving dbA comments proves dbB stays untouched
    const bReadMention = await ownerMember.appendInboxEvent({
      kind: "comment.mention",
      databaseId: dbB,
      databaseName: "Beta",
      title: "Already read mention in Beta",
      markRead: true,
    });

    // Archive read events scoped to comment.mention + comment.reply in dbA
    const archivedCommentsA = await ownerMember.archiveInbox({
      allRead: true,
      databaseId: dbA,
      kinds: ["comment.mention", "comment.reply"],
    });
    expect(archivedCommentsA).toEqual({
      updated: 2,
      unreadCount: 2,
      unreadByKind: {},
    });

    const archivedList = await ownerMember.queryInbox({ filter: "archived" });
    expect(archivedList.events.map((e) => e.id).sort()).toEqual([aMention.id, aReply.id].sort());

    // aPublish (read, dbA, pages.publish) and bReadMention (read, dbB, comment.mention) stay active
    const activeAll = await ownerMember.queryInbox({ filter: "all" });
    const activeIds = new Set(activeAll.events.map((e) => e.id));
    expect(activeIds.has(aMention.id)).toBe(false);
    expect(activeIds.has(aReply.id)).toBe(false);
    expect(activeIds.has(aPublish.id)).toBe(true);
    expect(activeIds.has(bMention.id)).toBe(true);
    expect(activeIds.has(bPublish.id)).toBe(true);
    expect(activeIds.has(bReadMention.id)).toBe(true);

    // 4. Verify backend forwarding of databaseId + kinds
    const backendMarkedB = await t.backend.inboxMarkRead(t.owner, {
      all: true,
      databaseId: dbB,
      kinds: ["comment.mention"],
    });
    expect(backendMarkedB).toEqual({
      updated: 1,
      unreadCount: 1,
      unreadByKind: { "pages.publish": 1 },
    });

    const backendArchivedB = await t.backend.inboxArchive(t.owner, {
      allRead: true,
      databaseId: dbB,
      kinds: ["comment.mention"],
    });
    expect(backendArchivedB).toEqual({
      updated: 2,
      unreadCount: 1,
      unreadByKind: { "pages.publish": 1 },
    });

    // 5. Reject invalid / empty kinds with INVALID_QUERY
    const emptyErr = await failure(ownerMember.markInboxRead({ all: true, kinds: [] }));
    expect(emptyErr.code).toBe("INVALID_QUERY");
    const badKindErr = await failure(
      ownerMember.archiveInbox({ allRead: true, kinds: ["not.valid" as never] }),
    );
    expect(badKindErr.code).toBe("INVALID_QUERY");
  });

  it("maps every inbox category to its exact event kinds via kindsForInboxCategory", () => {
    expect(kindsForInboxCategory("all")).toBeUndefined();
    expect(kindsForInboxCategory("comments")).toEqual([
      "comment.create",
      "comment.reply",
      "comment.mention",
      "comment.resolve",
    ]);
    expect(kindsForInboxCategory("sites")).toEqual(["pages.publish", "pages.delete"]);

    const covered = new Set<string>();
    for (const category of INBOX_CATEGORIES) {
      const kinds = kindsForInboxCategory(category);
      if (category === "all") {
        expect(kinds).toBeUndefined();
      } else {
        expect(kinds && kinds.length > 0).toBe(true);
        for (const k of kinds!) {
          expect(covered.has(k)).toBe(false);
          covered.add(k);
        }
      }
    }
    expect(covered.size).toBe(INBOX_EVENT_KINDS.length);
  });

  it("returns exact unreadByKind from queryInbox (org-wide and per-database) and sums per category", async () => {
    const t = await setup("workspace-inbox-unread-by-kind");
    const orgId = t.owner.orgId;
    const ownerMember = env.MEMBER_DO.getByName(doNames.member(orgId, t.owner.uid!));

    const dbA = "db_counts_a";
    const dbB = "db_counts_b";

    // Seed unread, read, and archived events across databases and kinds
    await ownerMember.appendInboxEvent({
      kind: "comment.mention",
      databaseId: dbA,
      title: "Mention 1 in A",
      markRead: false,
    });
    await ownerMember.appendInboxEvent({
      kind: "comment.mention",
      databaseId: dbA,
      title: "Mention 2 in A",
      markRead: false,
    });
    await ownerMember.appendInboxEvent({
      kind: "pages.publish",
      databaseId: dbA,
      title: "Publish in A",
      markRead: false,
    });
    await ownerMember.appendInboxEvent({
      kind: "comment.reply",
      databaseId: dbA,
      title: "Already read reply in A",
      markRead: true,
    });
    const toArchive = await ownerMember.appendInboxEvent({
      kind: "rules.apply",
      databaseId: dbA,
      title: "Archived rule in A",
      markRead: false,
    });
    await ownerMember.archiveInbox({ eventId: toArchive.id, archived: true });

    await ownerMember.appendInboxEvent({
      kind: "comment.reply",
      databaseId: dbB,
      title: "Unread reply in B",
      markRead: false,
    });
    await ownerMember.appendInboxEvent({
      kind: "notification",
      databaseId: null,
      title: "Org-wide alert",
      markRead: false,
    });

    // Org-wide query (even with filter: "all" or filter: "archived", unreadByKind reports exact unread totals)
    const orgWide = await ownerMember.queryInbox({ filter: "all" });
    expect(orgWide.unreadCount).toBe(5);
    expect(orgWide.unreadByKind).toEqual({
      "comment.mention": 2,
      "pages.publish": 1,
      "comment.reply": 1,
      notification: 1,
    });

    // Database-scoped query returns unreadByKind scoped to that database
    const scopedA = await ownerMember.queryInbox({ filter: "all", databaseId: dbA });
    expect(scopedA.unreadCount).toBe(5);
    expect(scopedA.unreadByKind).toEqual({
      "comment.mention": 2,
      "pages.publish": 1,
    });

    const scopedB = await ownerMember.queryInbox({ filter: "unread", databaseId: dbB });
    expect(scopedB.unreadByKind).toEqual({
      "comment.reply": 1,
    });

    // Pure category summation helper
    expect(unreadCountForInboxCategory(orgWide.unreadByKind, "all")).toBe(5);
    expect(unreadCountForInboxCategory(orgWide.unreadByKind, "comments")).toBe(3);
    expect(unreadCountForInboxCategory(orgWide.unreadByKind, "sites")).toBe(1);
    expect(unreadCountForInboxCategory(orgWide.unreadByKind, "data")).toBe(0);
    expect(unreadCountForInboxCategory(orgWide.unreadByKind, "access")).toBe(0);
    expect(unreadCountForInboxCategory(orgWide.unreadByKind, "notifications")).toBe(1);
    expect(unreadCountForInboxCategory(scopedA.unreadByKind, "all")).toBe(3);
    expect(unreadCountForInboxCategory(scopedA.unreadByKind, "comments")).toBe(2);
    expect(unreadCountForInboxCategory(null, "all")).toBe(0);
    expect(unreadCountForInboxCategory(undefined, "comments")).toBe(0);

    // Single-source bulk kinds schema export
    expect(MAX_INBOX_BULK_KINDS).toBe(Math.max(32, INBOX_EVENT_KINDS.length));
    expect(InboxBulkKindsSchema.safeParse(["comment.mention"]).success).toBe(true);
    expect(InboxBulkKindsSchema.safeParse([]).success).toBe(false);
  });

  it("wakes watchInbox({ unreadOnly: false }) on markInboxRead/archiveInbox while keeping unreadOnly: true quiet until new unread events", async () => {
    const t = await setup("workspace-inbox-watch-sync");
    const orgId = t.owner.orgId;
    const ownerMember = env.MEMBER_DO.getByName(doNames.member(orgId, t.owner.uid!));

    const dbA = "db_sync_a";
    const dbB = "db_sync_b";

    const evMention = await ownerMember.appendInboxEvent({
      kind: "comment.mention",
      databaseId: dbA,
      title: "Mention in A",
      markRead: false,
    });
    const evPublish = await ownerMember.appendInboxEvent({
      kind: "pages.publish",
      databaseId: dbA,
      title: "Publish in A",
      markRead: false,
    });
    const evOtherDb = await ownerMember.appendInboxEvent({
      kind: "notification",
      databaseId: dbB,
      title: "Notice in B",
      markRead: false,
    });

    const seq = evOtherDb.seq;

    // 1. Waking an org-wide unreadOnly: false watcher on markInboxRead({ eventId })
    //    while an unreadOnly: true watcher does NOT wake spuriously on read.
    const tReadStart = Date.now();
    const watchOnRead = ownerMember.watchInbox({ afterSeq: seq, unreadOnly: false, timeoutMs: 5_000 });
    const unreadOnlyOnRead = ownerMember.watchInbox({ afterSeq: seq, unreadOnly: true, timeoutMs: 80 });
    const readRes = await ownerMember.markInboxRead({ eventId: evMention.id, databaseId: dbA });
    expect(readRes).toEqual({
      updated: 1,
      unreadCount: 2,
      unreadByKind: { "pages.publish": 1 },
    });
    const resAfterRead = await watchOnRead;
    expect(Date.now() - tReadStart).toBeLessThan(2_000);
    expect(resAfterRead).toEqual({
      events: [],
      lastSeq: seq,
      unreadCount: 2,
      unreadByKind: {
        "pages.publish": 1,
        notification: 1,
      },
      timedOut: false,
    });
    const unreadOnlyReadRes = await unreadOnlyOnRead;
    expect(unreadOnlyReadRes).toEqual({
      events: [],
      lastSeq: seq,
      unreadCount: 2,
      unreadByKind: {
        "pages.publish": 1,
        notification: 1,
      },
      timedOut: true,
    });

    // 2. Waking a database-scoped unreadOnly: false watcher on archiveInbox({ eventId })
    //    while an unreadOnly: true watcher does NOT wake spuriously on archive.
    const tArchiveStart = Date.now();
    const watchScopedOnArchive = ownerMember.watchInbox({
      afterSeq: seq,
      databaseId: dbA,
      unreadOnly: false,
      timeoutMs: 5_000,
    });
    const unreadOnlyOnArchive = ownerMember.watchInbox({
      afterSeq: seq,
      databaseId: dbA,
      unreadOnly: true,
      timeoutMs: 80,
    });
    const archiveRes = await ownerMember.archiveInbox({
      eventId: evPublish.id,
      archived: true,
      databaseId: dbA,
    });
    expect(archiveRes).toEqual({
      updated: 1,
      unreadCount: 1,
      unreadByKind: {},
    });
    const resAfterArchive = await watchScopedOnArchive;
    expect(Date.now() - tArchiveStart).toBeLessThan(2_000);
    expect(resAfterArchive).toEqual({
      events: [],
      lastSeq: seq,
      unreadCount: 1,
      unreadByKind: {},
      timedOut: false,
    });
    const unreadOnlyArchiveRes = await unreadOnlyOnArchive;
    expect(unreadOnlyArchiveRes).toEqual({
      events: [],
      lastSeq: seq,
      unreadCount: 1,
      unreadByKind: {},
      timedOut: true,
    });

    // 3. Org-wide bulk markInboxRead({ all: true }) wakes even a database-scoped unreadOnly: false watcher
    const tBulkStart = Date.now();
    const watchOnBulk = ownerMember.watchInbox({
      afterSeq: seq,
      databaseId: dbB,
      unreadOnly: false,
      timeoutMs: 5_000,
    });
    const bulkRes = await ownerMember.markInboxRead({ all: true });
    expect(bulkRes).toEqual({
      updated: 1,
      unreadCount: 0,
      unreadByKind: {},
    });
    const resAfterBulk = await watchOnBulk;
    expect(Date.now() - tBulkStart).toBeLessThan(2_000);
    expect(resAfterBulk).toEqual({
      events: [],
      lastSeq: seq,
      unreadCount: 0,
      unreadByKind: {},
      timedOut: false,
    });

    // 4. unreadOnly: true watcher STILL wakes immediately when a new unread event arrives
    const tNewUnreadStart = Date.now();
    const unreadOnlyOnAppend = ownerMember.watchInbox({
      afterSeq: seq,
      unreadOnly: true,
      timeoutMs: 5_000,
    });
    const freshUnread = await ownerMember.appendInboxEvent({
      kind: "notification",
      databaseId: dbB,
      title: "Fresh unread alert",
      markRead: false,
    });
    const resAfterAppend = await unreadOnlyOnAppend;
    expect(Date.now() - tNewUnreadStart).toBeLessThan(2_000);
    expect(resAfterAppend.timedOut).toBe(false);
    expect(resAfterAppend.events.map((e) => e.id)).toEqual([freshUnread.id]);
    expect(resAfterAppend.unreadCount).toBe(1);
    expect(resAfterAppend.unreadByKind).toEqual({ notification: 1 });

    // 5. Unwoken watch still reports timedOut: true when timeout elapses
    const resTimeout = await ownerMember.watchInbox({ afterSeq: freshUnread.seq, timeoutMs: 30 });
    expect(resTimeout).toEqual({
      events: [],
      lastSeq: freshUnread.seq,
      unreadCount: 1,
      unreadByKind: { notification: 1 },
      timedOut: true,
    });
  });

  it("caps concurrent MemberDO inbox followers at 64 and evicts the oldest follower cleanly (L3)", async () => {
    const t = await setup("workspace-inbox-follower-cap");
    const orgId = t.owner.orgId;
    const ownerMember = env.MEMBER_DO.getByName(doNames.member(orgId, t.owner.uid!));

    const seed = await ownerMember.appendInboxEvent({
      kind: "notification",
      title: "Seed event",
      markRead: false,
    });

    // Open 64 concurrent long-polling followers (cap is 64)
    const followers: Array<Promise<Awaited<ReturnType<typeof ownerMember.watchInbox>>>> = [];
    for (let i = 0; i < 64; i += 1) {
      followers.push(ownerMember.watchInbox({ afterSeq: seed.seq, timeoutMs: 8_000 }));
    }

    // Wait one tick so all 64 RPCs have registered on the DO before opening the 65th
    await new Promise((resolve) => setTimeout(resolve, 50));

    // Opening a 65th follower must immediately evict the oldest (index 0)
    const tEvictStart = Date.now();
    const follower65 = ownerMember.watchInbox({ afterSeq: seed.seq, timeoutMs: 8_000 });
    const evictedFirst = (await followers[0]!) as Awaited<
      ReturnType<typeof ownerMember.watchInbox>
    > & { evicted?: boolean };
    expect(Date.now() - tEvictStart).toBeLessThan(2_000);
    expect(evictedFirst).toEqual({
      events: [],
      lastSeq: seed.seq,
      unreadCount: 1,
      unreadByKind: { notification: 1 },
      timedOut: true,
      evicted: true,
    });

    // Opening a 66th follower evicts the 2nd oldest (index 1)
    const follower66 = ownerMember.watchInbox({ afterSeq: seed.seq, timeoutMs: 8_000 });
    const evictedSecond = (await followers[1]!) as Awaited<
      ReturnType<typeof ownerMember.watchInbox>
    > & { evicted?: boolean };
    expect(evictedSecond.timedOut).toBe(true);
    expect(evictedSecond.evicted).toBe(true);
    expect(evictedSecond.events).toEqual([]);

    // Appending a new event wakes all remaining 64 active followers (indices 2..63 + 65 + 66) cleanly
    const liveEvent = await ownerMember.appendInboxEvent({
      kind: "notification",
      title: "Wake remaining 64",
      markRead: false,
    });
    const remaining = await Promise.all([...followers.slice(2), follower65, follower66]);
    expect(remaining).toHaveLength(64);
    for (const res of remaining) {
      expect(res.timedOut).toBe(false);
      expect((res as { evicted?: boolean }).evicted).toBeUndefined();
      expect(res.events.map((e) => e.id)).toEqual([liveEvent.id]);
      expect(res.unreadCount).toBe(2);
    }
  });

  it("listInitialInbox returns filter='unread' when unread > 0 and filter='all' when unread === 0 in one RPC", async () => {
    const t = await setup("inbox-initial-ssr");
    const orgId = t.owner.orgId;
    const ownerMember = env.MEMBER_DO.getByName(doNames.member(orgId, t.owner.uid!));

    // 1. Empty inbox -> filter="all", 0 events
    const empty = await ownerMember.listInitialInbox(40);
    expect(empty.filter).toBe("all");
    expect(empty.events).toEqual([]);
    expect(empty.unreadCount).toBe(0);

    // 2. Mix of read + unread events -> filter="unread" returning only unread items
    const readEv = await ownerMember.appendInboxEvent({
      kind: "notification",
      title: "Already read event",
      markRead: true,
    });
    const unreadEv = await ownerMember.appendInboxEvent({
      kind: "comment.mention",
      title: "Fresh mention for SSR",
      markRead: false,
    });
    const withUnread = await ownerMember.listInitialInbox(40);
    expect(withUnread.filter).toBe("unread");
    expect(withUnread.unreadCount).toBe(1);
    expect(withUnread.unreadByKind).toEqual({ "comment.mention": 1 });
    expect(withUnread.events.map((e) => e.id)).toEqual([unreadEv.id]);

    // 3. After marking all read -> filter="all" returning both read events
    await ownerMember.markInboxRead({ all: true });
    const allRead = await ownerMember.listInitialInbox(40);
    expect(allRead.filter).toBe("all");
    expect(allRead.unreadCount).toBe(0);
    expect(allRead.events.map((e) => e.id)).toEqual([unreadEv.id, readEv.id]);
  });

  it("resolveInitialInboxState seeds loading=false and skips initial client fetch when SSR preload is present", () => {
    const sampleEvent = {
      id: "ev_1",
      seq: 40,
      kind: "comment.mention" as const,
      databaseId: "db_1",
      databaseName: "Demo",
      title: "Fresh mention",
      body: null,
      href: null,
      actor: null,
      details: {},
      repeatCount: 1,
      readAt: null,
      archivedAt: null,
      createdAt: "2026-12-19T12:00:00.000Z",
      ts: Date.parse("2026-12-19T12:00:00.000Z"),
    };

    const seeded = resolveInitialInboxState({
      initialUnreadCount: 1,
      initialInbox: {
        filter: "unread",
        events: [sampleEvent],
        nextBeforeSeq: 12,
        lastSeq: 40,
        unreadCount: 1,
        unreadByKind: { "comment.mention": 1 },
      },
    });
    expect(seeded.loading).toBe(false);
    expect(seeded.seededFromSsr).toBe(true);
    expect(seeded.filter).toBe("unread");
    expect(seeded.listState).toEqual({
      events: [sampleEvent],
      nextBeforeSeq: 12,
      hasLoadedMore: false,
    });
    expect(seeded.unreadByKind).toEqual({ "comment.mention": 1 });

    // Without SSR preload, falls back to loading=true and initial fetch
    const fallback = resolveInitialInboxState({
      initialUnreadCount: 0,
      initialInbox: null,
    });
    expect(fallback.loading).toBe(true);
    expect(fallback.seededFromSsr).toBe(false);
    expect(fallback.filter).toBe("all");
    expect(fallback.listState).toEqual({ events: [], nextBeforeSeq: null, hasLoadedMore: false });
    expect(fallback.unreadByKind).toBeNull();

    // shouldFetchInboxFirstPage skips redundant initial fetch on seeded key, refetches on filter/db change
    expect(shouldFetchInboxFirstPage("unread::", "unread", "")).toBe(false);
    expect(shouldFetchInboxFirstPage("unread::", "all", "")).toBe(true);
    expect(shouldFetchInboxFirstPage("unread::", "unread", "db_1")).toBe(true);
    expect(shouldFetchInboxFirstPage(null, "unread", "")).toBe(true);
  });
});
