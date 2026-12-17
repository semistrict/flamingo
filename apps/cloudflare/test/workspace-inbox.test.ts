import { describe, expect, it } from "vitest";
import { createId, doNames, RESERVED_PAGES_COLLECTION, type AuthContext } from "@flamingo/protocol";
import { env } from "./env.ts";
import { buildFlamingoBackend } from "../src/backend.ts";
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

    // Agent acting on behalf of owner publishes a page -> arrives UNREAD in owner's inbox!
    const agentAuth: AuthContext = {
      ...t.owner,
      actorAgent: { id: createId("agent"), name: "Claude", handle: "claude", kind: "coding" },
    };
    await t.dbStub.createRecord(agentAuth, RESERVED_PAGES_COLLECTION, {
      route: "/",
      contentType: "text/html",
      html: "<!doctype html><html><body>Hello</body></html>",
    });

    const ownerUnread = await ownerMember.queryInbox({ filter: "unread" });
    const publishEv = ownerUnread.events.find((e) => e.kind === "pages.publish");
    expect(publishEv).toBeDefined();
    expect(publishEv?.title).toContain("/");
    expect(publishEv?.actor?.agentName).toBe("Claude");
    expect(publishEv?.href).toContain(`/sites/${orgId}/${t.databaseId}/`);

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
});
