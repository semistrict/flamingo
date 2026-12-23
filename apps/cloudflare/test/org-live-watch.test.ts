import { runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createId, doNames, type OrgOverview } from "@flamingo/protocol";
import { ALL_ORG_CHANGE_AREAS, OrgEventHub, type OrgWatchResult } from "../src/dos/org-events.ts";
import { bouncerIdentity } from "../src/bouncer/identity.ts";
import { env } from "./env.ts";
import { APP_ORIGIN, BOUNCER_ISSUER, fakeBouncer } from "./fake-bouncer.ts";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sameOriginHeaders(cookie: string, withJson = false): Record<string, string> {
  return {
    Cookie: cookie,
    Origin: APP_ORIGIN,
    ...(withJson ? { "Content-Type": "application/json" } : {}),
  };
}

describe("Wave 29H-2 — OrgDO Live Push Watch & Console Org Watch API", () => {
  it("wakes OrgDO.watchOrgChanges immediately (< 500ms) on database create, rename, move, and delete", async () => {
    const orgId = createId("org");
    const ownerId = createId("user");
    const orgStub = env.ORG_DO.getByName(doNames.org(orgId));
    await orgStub.initOrg({ orgId, name: "Live Watch DB Org", opsLimit: 100_000 });

    const folder = await orgStub.createFolder({ name: "Target Folder" });
    // Catch current seq immediately (folder creation incremented seq to 1)
    const initial = await orgStub.watchOrgChanges({ afterSeq: 0, timeoutMs: 5_000 });
    expect(initial.timedOut).toBe(false);
    expect(initial.seq).toBeGreaterThanOrEqual(1);
    let seq = initial.seq;

    // 1. Database create wakes suspended watcher immediately
    const createWatch = orgStub.watchOrgChanges({ afterSeq: seq, timeoutMs: 10_000 });
    await delay(25);
    const tCreateStart = Date.now();
    const db = await orgStub.createDatabase({ name: "Reactive DB", ownerId });
    const tCreateDone = Date.now();
    const createEvent = await createWatch;
    expect(Date.now() - tCreateDone).toBeLessThan(500);
    expect(Date.now() - tCreateStart).toBeLessThan(5_000);
    expect(createEvent.timedOut).toBe(false);
    expect(createEvent.seq).toBeGreaterThan(seq);
    expect(createEvent.areas).toContain("databases");
    seq = createEvent.seq;

    // 2. Database rename wakes suspended watcher immediately
    const renameWatch = orgStub.watchOrgChanges({ afterSeq: seq, timeoutMs: 10_000 });
    await delay(25);
    const tRenameStart = Date.now();
    await orgStub.renameDatabase({ databaseId: db.id, name: "Reactive DB Renamed" });
    const tRenameDone = Date.now();
    const renameEvent = await renameWatch;
    expect(Date.now() - tRenameDone).toBeLessThan(500);
    expect(Date.now() - tRenameStart).toBeLessThan(5_000);
    expect(renameEvent.timedOut).toBe(false);
    expect(renameEvent.seq).toBeGreaterThan(seq);
    expect(renameEvent.areas).toContain("databases");
    seq = renameEvent.seq;

    // 3. Database move wakes suspended watcher immediately
    const moveWatch = orgStub.watchOrgChanges({ afterSeq: seq, timeoutMs: 10_000 });
    await delay(25);
    const tMoveStart = Date.now();
    await orgStub.moveDatabase({ databaseId: db.id, folderId: folder.id });
    const tMoveDone = Date.now();
    const moveEvent = await moveWatch;
    expect(Date.now() - tMoveDone).toBeLessThan(500);
    expect(Date.now() - tMoveStart).toBeLessThan(5_000);
    expect(moveEvent.timedOut).toBe(false);
    expect(moveEvent.seq).toBeGreaterThan(seq);
    expect(moveEvent.areas).toContain("databases");
    seq = moveEvent.seq;

    // 4. Database delete wakes suspended watcher immediately
    const deleteWatch = orgStub.watchOrgChanges({ afterSeq: seq, timeoutMs: 10_000 });
    await delay(25);
    const tDeleteStart = Date.now();
    await orgStub.deleteDatabase({ databaseId: db.id, confirmDatabaseId: db.id });
    const tDeleteDone = Date.now();
    const deleteEvent = await deleteWatch;
    expect(Date.now() - tDeleteDone).toBeLessThan(500);
    expect(Date.now() - tDeleteStart).toBeLessThan(5_000);
    expect(deleteEvent.timedOut).toBe(false);
    expect(deleteEvent.seq).toBeGreaterThan(seq);
    expect(deleteEvent.areas).toContain("databases");
  });

  it("wakes immediately on folder create/delete, theme/access/team updates, and returns immediately when afterSeq < currentSeq", async () => {
    const orgId = createId("org");
    const orgStub = env.ORG_DO.getByName(doNames.org(orgId));
    await orgStub.initOrg({ orgId, name: "Live Watch Folder Org", opsLimit: 100_000 });

    // Folder creation wakes suspended watcher immediately
    const createWatch = orgStub.watchOrgChanges({ timeoutMs: 10_000 });
    await delay(25);
    const tCreateStart = Date.now();
    const folder = await orgStub.createFolder({ name: "Engineering" });
    const tCreateDone = Date.now();
    const createEvent = await createWatch;
    expect(Date.now() - tCreateDone).toBeLessThan(500);
    expect(Date.now() - tCreateStart).toBeLessThan(5_000);
    expect(createEvent.timedOut).toBe(false);
    expect(createEvent.areas).toContain("folders");
    const seqAfterCreate = createEvent.seq;

    // Folder deletion wakes suspended watcher immediately
    const deleteWatch = orgStub.watchOrgChanges({ afterSeq: seqAfterCreate, timeoutMs: 10_000 });
    await delay(25);
    const tDeleteStart = Date.now();
    await orgStub.deleteFolder({ folderId: folder.id });
    const tDeleteDone = Date.now();
    const deleteEvent = await deleteWatch;
    expect(Date.now() - tDeleteDone).toBeLessThan(500);
    expect(Date.now() - tDeleteStart).toBeLessThan(5_000);
    expect(deleteEvent.timedOut).toBe(false);
    expect(deleteEvent.seq).toBeGreaterThan(seqAfterCreate);
    expect(deleteEvent.areas).toContain("folders");
    const seqBeforeBatch = deleteEvent.seq;

    // Multiple mutations while not watching: afterSeq < currentSeq returns immediately with union of areas
    await orgStub.createTeam({ name: "Platform", slug: "platform" });
    await orgStub.setDefaultDbAccess("viewer");
    await orgStub.setOrgTheme({ colors: { accent: "#ec4899" } }, null);

    const tCatchup = Date.now();
    const catchup = await orgStub.watchOrgChanges({ afterSeq: seqBeforeBatch, timeoutMs: 10_000 });
    expect(Date.now() - tCatchup).toBeLessThan(500);
    expect(catchup.timedOut).toBe(false);
    expect(catchup.seq).toBeGreaterThan(seqBeforeBatch);
    expect(catchup.areas).toEqual(expect.arrayContaining(["teams", "access", "theme", "audit"]));
  });

  it("caps per-user and global followers with evicted=true, detects epoch mismatches, and falls back to all areas beyond ring buffer", async () => {
    const hub = new OrgEventHub();
    expect(hub.epoch).toBeTruthy();

    // 1. Epoch mismatch returns immediately with all areas and timedOut=false
    const tEpoch = Date.now();
    const mismatch = await hub.watch({ afterSeq: 0, epoch: "previous-do-epoch", timeoutMs: 10_000 });
    expect(Date.now() - tEpoch).toBeLessThan(200);
    expect(mismatch.timedOut).toBe(false);
    expect(mismatch.evicted).toBeUndefined();
    expect(mismatch.epoch).toBe(hub.epoch);
    expect(mismatch.areas).toEqual([...ALL_ORG_CHANGE_AREAS]);

    // 2. Per-user cap (8 concurrent watches) evicts only that user's oldest watcher with evicted=true
    const userBWatch = hub.watch({ timeoutMs: 10_000, userId: "user_b" });
    const userAOldest = hub.watch({ timeoutMs: 10_000, userId: "user_a" });
    const userAOthers: Array<Promise<OrgWatchResult>> = [];
    for (let i = 0; i < 8; i++) {
      userAOthers.push(hub.watch({ timeoutMs: 10_000, userId: "user_a" }));
    }
    const userAEvicted = await userAOldest;
    expect(userAEvicted.timedOut).toBe(true);
    expect(userAEvicted.evicted).toBe(true);
    expect(userAEvicted.areas).toEqual([]);
    expect(userAEvicted.epoch).toBe(hub.epoch);

    // User B's watcher was NOT evicted by user A's burst; emitting wakes both User B and User A's 8 active watchers
    hub.emit(["teams"]);
    const [userBResult, ...userAResults] = await Promise.all([userBWatch, ...userAOthers]);
    expect(userBResult.timedOut).toBe(false);
    expect(userBResult.evicted).toBeUndefined();
    expect(userBResult.areas).toContain("teams");
    expect(userAResults.every((r) => !r.timedOut && r.evicted === undefined && r.areas.includes("teams"))).toBe(true);

    // 3. Global cap (256 concurrent followers across users) evicts oldest watcher with evicted=true
    const oldest = hub.watch({ timeoutMs: 10_000, userId: "global_oldest" });
    const others: Array<Promise<OrgWatchResult>> = [];
    for (let i = 0; i < 256; i++) {
      others.push(hub.watch({ timeoutMs: 10_000, userId: `global_user_${i}` }));
    }
    const evicted = await oldest;
    expect(evicted.timedOut).toBe(true);
    expect(evicted.evicted).toBe(true);
    expect(evicted.areas).toEqual([]);
    expect(evicted.epoch).toBe(hub.epoch);

    // Emitting wakes all remaining 256 followers immediately
    hub.emit(["databases"]);
    const woken = await Promise.all(others);
    expect(woken.every((r) => !r.timedOut && r.evicted === undefined && r.areas.includes("databases"))).toBe(true);

    // 4. Emit > 64 events so seq=1 falls out of the ring buffer
    for (let i = 0; i < 70; i++) {
      hub.emit(["folders"]);
    }
    const stale = await hub.watch({ afterSeq: 1, epoch: hub.epoch, timeoutMs: 10_000 });
    expect(stale.timedOut).toBe(false);
    expect(stale.epoch).toBe(hub.epoch);
    expect(stale.areas).toEqual(expect.arrayContaining([...ALL_ORG_CHANGE_AREAS]));
  });

  it("seeds watchOrgChanges from getOverview eventsSeq/eventsEpoch so SSR-gap mutations wake immediately", async () => {
    const orgId = createId("org");
    const ownerId = createId("user");
    const orgStub = env.ORG_DO.getByName(doNames.org(orgId));
    await orgStub.initOrg({ orgId, name: "SSR Gap Seed Org", opsLimit: 100_000 });

    const overview = (await orgStub.getOverview({
      uid: ownerId,
      isGuest: false,
      member: { id: ownerId, roles: ["admin"], siteGrants: ["*"] },
    })) as unknown as OrgOverview;

    expect(typeof overview.eventsSeq).toBe("number");
    expect(typeof overview.eventsEpoch).toBe("string");
    expect(overview.eventsEpoch!.length).toBeGreaterThan(0);

    // Mutate AFTER getOverview returns and BEFORE watchOrgChanges starts (simulates SSR -> hydration gap)
    await orgStub.createDatabase({ name: "Gap DB", ownerId });

    const tWatchStart = Date.now();
    const watch = await orgStub.watchOrgChanges({
      afterSeq: overview.eventsSeq,
      epoch: overview.eventsEpoch,
      timeoutMs: 10_000,
    });
    expect(Date.now() - tWatchStart).toBeLessThan(500);
    expect(watch.timedOut).toBe(false);
    expect(watch.seq).toBeGreaterThan(overview.eventsSeq!);
    expect(watch.epoch).toBe(overview.eventsEpoch);
    expect(watch.areas).toEqual(expect.arrayContaining(["databases", "audit"]));
  });

  it("requires active non-guest membership on GET /api/console/org/watch and wakes cleanly on live org mutation", async () => {
    // 1. Unauthenticated request returns 401
    const unauthRes = await SELF.fetch(`${APP_ORIGIN}/api/console/org/watch?timeoutMs=1000`);
    expect(unauthRes.status).toBe(401);

    // 2. Authenticated Console session watches live, returns epoch, and wakes immediately on mutation
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const cookie = await fakeBouncer.signIn({
        id_token: fakeBouncer.signIdToken({
          sub: "sub_org_watch_owner",
          name: "Wanda Watcher",
          org_id: "org_console_live_watch",
          org_name: "Live Watch Org",
          role: "admin",
          roles: ["admin"],
          permissions: ["site:manage"],
        }),
      });

      // Start suspended watch request
      const watchPromise = SELF.fetch(`${APP_ORIGIN}/api/console/org/watch?timeoutMs=10000`, {
        method: "GET",
        headers: { Cookie: cookie, Accept: "application/json" },
      });

      await delay(50);
      const tMutateStart = Date.now();
      const createRes = await SELF.fetch(`${APP_ORIGIN}/api/console/sites`, {
        method: "POST",
        headers: sameOriginHeaders(cookie, true),
        body: JSON.stringify({ name: "Live HTTP Watch DB" }),
      });
      expect(createRes.status).toBe(201);
      const tMutateDone = Date.now();

      const watchRes = await watchPromise;
      expect(Date.now() - tMutateDone).toBeLessThan(500);
      expect(Date.now() - tMutateStart).toBeLessThan(5_000);
      expect(watchRes.status).toBe(200);
      expect(watchRes.headers.get("Cache-Control")).toBe("no-store");
      const watchBody = (await watchRes.json()) as OrgWatchResult;
      expect(watchBody.timedOut).toBe(false);
      expect(watchBody.seq).toBeGreaterThanOrEqual(1);
      expect(typeof watchBody.epoch).toBe("string");
      expect(watchBody.epoch.length).toBeGreaterThan(0);
      expect(watchBody.areas).toContain("databases");

      // Immediate catch-up when passing an older afterSeq with matching epoch
      const catchupRes = await SELF.fetch(
        `${APP_ORIGIN}/api/console/org/watch?afterSeq=0&epoch=${encodeURIComponent(watchBody.epoch)}&timeoutMs=10000`,
        {
          method: "GET",
          headers: { Cookie: cookie, Accept: "application/json" },
        },
      );
      expect(catchupRes.status).toBe(200);
      const catchupBody = (await catchupRes.json()) as OrgWatchResult;
      expect(catchupBody.timedOut).toBe(false);
      expect(catchupBody.seq).toBe(watchBody.seq);
      expect(catchupBody.epoch).toBe(watchBody.epoch);
      expect(catchupBody.areas).toContain("databases");

      // Stale epoch forces immediate all-areas refresh even when afterSeq is already current
      const staleEpochRes = await SELF.fetch(
        `${APP_ORIGIN}/api/console/org/watch?afterSeq=${watchBody.seq}&epoch=stale-epoch&timeoutMs=10000`,
        {
          method: "GET",
          headers: { Cookie: cookie, Accept: "application/json" },
        },
      );
      expect(staleEpochRes.status).toBe(200);
      const staleEpochBody = (await staleEpochRes.json()) as OrgWatchResult;
      expect(staleEpochBody.timedOut).toBe(false);
      expect(staleEpochBody.epoch).toBe(watchBody.epoch);
      expect(staleEpochBody.areas).toEqual([...ALL_ORG_CHANGE_AREAS]);

      // 3. Guest user receives 403 FORBIDDEN_SCOPE
      const guestCookie = await fakeBouncer.signIn({
        id_token: fakeBouncer.signIdToken({
          sub: "sub_org_watch_guest",
          name: "Gary Guest",
          org_id: "org_console_live_watch",
          org_name: "Live Watch Org",
          role: "guest",
          roles: ["guest"],
          permissions: [],
        }),
      });
      const guestRes = await SELF.fetch(`${APP_ORIGIN}/api/console/org/watch?timeoutMs=1000`, {
        method: "GET",
        headers: { Cookie: guestCookie, Accept: "application/json" },
      });
      expect(guestRes.status).toBe(403);
      expect(await guestRes.json()).toMatchObject({ error: { code: "FORBIDDEN_SCOPE" } });

      // 4. Active non-admin member succeeds, then after removal from MemberDO receives 403 FORBIDDEN_SCOPE
      const memberSub = "sub_org_watch_removed_member";
      const memberCookie = await fakeBouncer.signIn({
        id_token: fakeBouncer.signIdToken({
          sub: memberSub,
          name: "Mona Member",
          org_id: "org_console_live_watch",
          org_name: "Live Watch Org",
          role: "member",
          roles: ["member"],
          permissions: [],
        }),
      });
      const activeMemberRes = await SELF.fetch(
        `${APP_ORIGIN}/api/console/org/watch?afterSeq=0&timeoutMs=1000`,
        {
          method: "GET",
          headers: { Cookie: memberCookie, Accept: "application/json" },
        },
      );
      expect(activeMemberRes.status).toBe(200);

      const memberIdentity = await bouncerIdentity(BOUNCER_ISSUER, {
        sub: memberSub,
        name: "Mona Member",
        orgId: "org_console_live_watch",
        orgName: "Live Watch Org",
        role: "member",
        roles: ["member"],
        permissions: [],
        appRole: "member",
        isAdmin: false,
        waitlisted: false,
        act: null,
      });
      const memberStub = env.MEMBER_DO.getByName(doNames.member(memberIdentity.orgId, memberIdentity.userId));
      await runInDurableObject(memberStub, (_instance, state) => {
        state.storage.sql.exec("DELETE FROM _member_meta");
      });
      const removedRes = await SELF.fetch(`${APP_ORIGIN}/api/console/org/watch?timeoutMs=1000`, {
        method: "GET",
        headers: { Cookie: memberCookie, Accept: "application/json" },
      });
      expect(removedRes.status).toBe(403);
      expect(await removedRes.json()).toMatchObject({ error: { code: "FORBIDDEN_SCOPE" } });
    } finally {
      restore();
    }
  });
});
