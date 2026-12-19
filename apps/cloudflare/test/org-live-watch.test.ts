import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createId, doNames } from "@flamingo/protocol";
import { OrgEventHub, type OrgWatchResult } from "../src/dos/org-events.ts";
import { env } from "./env.ts";
import { APP_ORIGIN, fakeBouncer } from "./fake-bouncer.ts";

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

  it("caps concurrent followers and falls back to all areas when afterSeq lags beyond ring buffer", async () => {
    const hub = new OrgEventHub();

    // Evicts oldest follower cleanly once 256 concurrent followers are exceeded
    const oldest = hub.watch({ timeoutMs: 10_000 });
    const others: Array<Promise<OrgWatchResult>> = [];
    for (let i = 0; i < 256; i++) {
      others.push(hub.watch({ timeoutMs: 10_000 }));
    }
    const evicted = await oldest;
    expect(evicted.timedOut).toBe(true);
    expect(evicted.areas).toEqual([]);

    // Emitting wakes all remaining 256 followers immediately
    hub.emit(["databases"]);
    const woken = await Promise.all(others);
    expect(woken.every((r) => !r.timedOut && r.areas.includes("databases"))).toBe(true);

    // Emit > 64 events so seq=1 falls out of the ring buffer
    for (let i = 0; i < 70; i++) {
      hub.emit(["folders"]);
    }
    const stale = await hub.watch({ afterSeq: 1, timeoutMs: 10_000 });
    expect(stale.timedOut).toBe(false);
    expect(stale.areas).toEqual(
      expect.arrayContaining(["databases", "folders", "teams", "theme", "connections", "access", "audit"]),
    );
  });

  it("requires authentication on GET /api/console/org/watch and wakes cleanly on live org mutation", async () => {
    // 1. Unauthenticated request returns 401
    const unauthRes = await SELF.fetch(`${APP_ORIGIN}/api/console/org/watch?timeoutMs=1000`);
    expect(unauthRes.status).toBe(401);

    // 2. Authenticated Console session watches live and wakes immediately when a DB is created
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
          permissions: ["db:manage"],
        }),
      });

      // Start suspended watch request
      const watchPromise = SELF.fetch(`${APP_ORIGIN}/api/console/org/watch?timeoutMs=10000`, {
        method: "GET",
        headers: { Cookie: cookie, Accept: "application/json" },
      });

      await delay(50);
      const tMutateStart = Date.now();
      const createRes = await SELF.fetch(`${APP_ORIGIN}/api/console/databases`, {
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
      expect(watchBody.areas).toContain("databases");

      // Immediate catch-up when passing an older afterSeq
      const catchupRes = await SELF.fetch(
        `${APP_ORIGIN}/api/console/org/watch?afterSeq=0&timeoutMs=10000`,
        {
          method: "GET",
          headers: { Cookie: cookie, Accept: "application/json" },
        },
      );
      expect(catchupRes.status).toBe(200);
      const catchupBody = (await catchupRes.json()) as OrgWatchResult;
      expect(catchupBody.timedOut).toBe(false);
      expect(catchupBody.seq).toBe(watchBody.seq);
      expect(catchupBody.areas).toContain("databases");
    } finally {
      restore();
    }
  });
});
