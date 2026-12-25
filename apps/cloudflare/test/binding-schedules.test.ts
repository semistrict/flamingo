import { runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  doNames,
  type AuditLogQueryResponse,
  type AuthContext,
  type BindingSchedule,
  type RecordEnvelope,
} from "@flamingo/protocol";
import type {
  ConsoleDatabaseSchedulesResponse,
  ConsoleScheduleDeleteResponse,
  ConsoleScheduleMutationResponse,
  ConsoleScheduleRunNowResponse,
  ConsoleScheduleRunsResponse,
} from "../src/api/console-databases/bindings-code.ts";
import { deriveUserId } from "../src/bouncer.ts";
import { buildScheduleRunnerSource } from "../src/dos/database-schedules.ts";
import { env } from "./env.ts";
import { APP_ORIGIN, BOUNCER_ISSUER, fakeBouncer } from "./fake-bouncer.ts";
import { holdAlarms } from "./encryption-helpers.ts";
import { deployTestConfigDo } from "./git-site-helper.ts";

function sameOriginHeaders(cookie: string, withJson = false): Record<string, string> {
  return {
    Cookie: cookie,
    Origin: APP_ORIGIN,
    ...(withJson ? { "Content-Type": "application/json" } : {}),
  };
}

const ROLLUP_BINDING_SOURCE = `export default class Rollups {
  async summarize(label: string, bonus: number): Promise<{ label: string; openCount: number; bonus: number; callerType: string }> {
    const { records } = await this.env.DB.query({ collection: "tasks", where: { status: "open" } });
    const existing = await this.env.DB.get("rollups/latest");
    const runs = ((existing?.data?.runs as number | undefined) ?? 0) + 1;
    const payload = {
      label,
      openCount: records.length,
      bonus,
      runs,
      callerType: this.env.CALLER.principalType,
    };
    if (existing) {
      await this.env.DB.update("rollups/latest", payload);
    } else {
      await this.env.DB.create("rollups", payload, { id: "latest" });
    }
    return { label, openCount: records.length, bonus, callerType: this.env.CALLER.principalType };
  }

  async failAlways(reason: string): Promise<never> {
    throw new Error(reason || "scheduled failure");
  }
}`;

async function setupConsoleDatabase(label: string) {
  const bouncerOrgId = `org_sched_${label}`;
  const ownerSub = `sub_sched_owner_${label}`;
  const memberSub = `sub_sched_member_${label}`;

  const ownerCookie = await fakeBouncer.signIn({
    id_token: fakeBouncer.signIdToken({
      sub: ownerSub,
      name: "Owen Owner",
      org_id: bouncerOrgId,
      org_name: `Schedule Org ${label}`,
      role: "member",
      roles: ["member"],
      permissions: ["site:manage"],
    }),
  });
  const memberCookie = await fakeBouncer.signIn({
    id_token: fakeBouncer.signIdToken({
      sub: memberSub,
      name: "Maya Member",
      org_id: bouncerOrgId,
      org_name: `Schedule Org ${label}`,
      role: "member",
      roles: ["member"],
      permissions: ["site:manage"],
    }),
  });

  const createDbRes = await SELF.fetch(`${APP_ORIGIN}/api/console/sites`, {
    method: "POST",
    headers: sameOriginHeaders(ownerCookie, true),
    body: JSON.stringify({ name: `Schedules DB ${label}` }),
  });
  expect(createDbRes.status).toBe(201);
  const dbMeta = (await createDbRes.json()) as { id: string; orgId: string; name: string };
  const ownerUid = await deriveUserId(BOUNCER_ISSUER, ownerSub);
  const ownerAuth: AuthContext = {
    uid: ownerUid,
    orgId: dbMeta.orgId,
    member: { id: `mem_${dbMeta.orgId}:${ownerUid}`, roles: ["member"], siteGrants: ["*"] },
    siteRoles: ["owner"],
    principalType: "user",
    claims: { name: "Owen Owner" },
    session: null,
    agent: null,
    scopes: ["*"],
    issuer: BOUNCER_ISSUER,
    personalSession: true,
  };
  const db = env.DATABASE_DO.getByName(doNames.site(dbMeta.orgId, dbMeta.id));
  await holdAlarms(db);

  return { dbMeta, ownerCookie, memberCookie, ownerUid, ownerAuth, db };
}

describe("Wave 29B — Scheduled Automations on Stored Bindings", () => {
  it("enforces auth, owner-only authz, validation, HTTP methods, and schedule CRUD", { timeout: 30_000 }, async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const { dbMeta, ownerCookie, memberCookie, ownerAuth, db } =
        await setupConsoleDatabase("crud");
      const baseUrl = `${APP_ORIGIN}/api/console/sites/${encodeURIComponent(dbMeta.id)}/schedules`;

      // 1-4. Auth (401), non-owner authz (403), method not allowed (405), and missing binding (404)
      const [unauth, memberList, memberCreate, badMethod, missingBinding] = await Promise.all([
        SELF.fetch(baseUrl, { headers: { Origin: APP_ORIGIN } }),
        SELF.fetch(baseUrl, { headers: sameOriginHeaders(memberCookie) }),
        SELF.fetch(baseUrl, {
          method: "POST",
          headers: sameOriginHeaders(memberCookie, true),
          body: JSON.stringify({
            name: "Member attempt",
            bindingName: "ROLLUPS",
            method: "summarize",
            schedule: "every 15m",
          }),
        }),
        SELF.fetch(baseUrl, {
          method: "PUT",
          headers: sameOriginHeaders(ownerCookie, true),
          body: "{}",
        }),
        SELF.fetch(baseUrl, {
          method: "POST",
          headers: sameOriginHeaders(ownerCookie, true),
          body: JSON.stringify({
            name: "Missing binding",
            bindingName: "DOES_NOT_EXIST",
            method: "run",
            schedule: "every 15m",
          }),
        }),
      ]);

      expect(unauth.status).toBe(401);
      expect(await unauth.json()).toMatchObject({ error: { code: "UNAUTHENTICATED" } });

      expect(memberList.status).toBe(403);
      expect(await memberList.json()).toMatchObject({ error: { code: "FORBIDDEN_SCOPE" } });
      expect(memberCreate.status).toBe(403);

      expect(badMethod.status).toBe(405);
      expect(badMethod.headers.get("Allow")).toBe("GET, POST");
      expect(await badMethod.json()).toMatchObject({ error: { code: "METHOD_NOT_ALLOWED" } });

      expect(missingBinding.status).toBe(404);
      expect(await missingBinding.json()).toMatchObject({ error: { code: "NOT_FOUND" } });

      // Install a stored binding
      await deployTestConfigDo(db, ownerAuth, {
        bindings: {
          ROLLUPS: { description: "Task rollups.", source: ROLLUP_BINDING_SOURCE },
        },
      });

      // 5. Rejects <5m intervals, <5m cron, and invalid/forbidden method names
      const badBodies = [
        { name: "Too fast interval", bindingName: "ROLLUPS", method: "summarize", schedule: "every 2m" },
        { name: "Too fast cron", bindingName: "ROLLUPS", method: "summarize", schedule: "* * * * *" },
        { name: "Too fast step", bindingName: "ROLLUPS", method: "summarize", schedule: "*/3 * * * *" },
        { name: "Forbidden proto", bindingName: "ROLLUPS", method: "__proto__", schedule: "every 15m" },
        { name: "Forbidden ctor", bindingName: "ROLLUPS", method: "constructor", schedule: "every 15m" },
        { name: "Invalid method", bindingName: "ROLLUPS", method: "bad-method", schedule: "every 15m" },
      ];
      const badResponses = await Promise.all(
        badBodies.map((badBody) =>
          SELF.fetch(baseUrl, {
            method: "POST",
            headers: sameOriginHeaders(ownerCookie, true),
            body: JSON.stringify(badBody),
          }),
        ),
      );
      for (const res of badResponses) {
        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({ error: { code: "INVALID_QUERY" } });
      }

      // 6. Create valid schedule -> 201
      const createRes = await SELF.fetch(baseUrl, {
        method: "POST",
        headers: sameOriginHeaders(ownerCookie, true),
        body: JSON.stringify({
          name: "Daily rollup",
          bindingName: "ROLLUPS",
          method: "summarize",
          args: ["daily", 5],
          schedule: "0 9 * * *",
        }),
      });
      expect(createRes.status).toBe(201);
      expect(createRes.headers.get("Cache-Control")).toBe("no-store");
      const { schedule } = (await createRes.json()) as ConsoleScheduleMutationResponse;
      expect(schedule).toMatchObject({
        name: "Daily rollup",
        bindingName: "ROLLUPS",
        method: "summarize",
        args: ["daily", 5],
        schedule: "0 9 * * *",
        scheduleLabel: "Daily at 09:00 UTC",
        enabled: true,
        lastRunAt: null,
        lastStatus: null,
      });
      expect(schedule.nextRunAt).toBeTruthy();

      // 7. List schedules -> contains created schedule
      const listRes = await SELF.fetch(baseUrl, { headers: sameOriginHeaders(ownerCookie) });
      expect(listRes.status).toBe(200);
      const listed = (await listRes.json()) as ConsoleDatabaseSchedulesResponse;
      expect(listed.schedules.map((s) => s.id)).toEqual([schedule.id]);

      // 8. Pause & resume via PATCH
      const itemUrl = `${baseUrl}/${encodeURIComponent(schedule.id)}`;
      const pauseRes = await SELF.fetch(itemUrl, {
        method: "PATCH",
        headers: sameOriginHeaders(ownerCookie, true),
        body: JSON.stringify({ enabled: false }),
      });
      expect(pauseRes.status).toBe(200);
      const paused = ((await pauseRes.json()) as ConsoleScheduleMutationResponse).schedule;
      expect(paused.enabled).toBe(false);
      expect(paused.nextRunAt).toBeNull();

      const resumeRes = await SELF.fetch(itemUrl, {
        method: "PATCH",
        headers: sameOriginHeaders(ownerCookie, true),
        body: JSON.stringify({ enabled: true, schedule: "every 15m" }),
      });
      expect(resumeRes.status).toBe(200);
      const resumed = ((await resumeRes.json()) as ConsoleScheduleMutationResponse).schedule;
      expect(resumed.enabled).toBe(true);
      expect(resumed.schedule).toBe("every 15m");
      expect(resumed.scheduleLabel).toBe("Every 15 minutes");
      expect(resumed.nextRunAt).toBeTruthy();

      // 9. Delete schedule -> 200 and list is empty
      const delRes = await SELF.fetch(itemUrl, {
        method: "DELETE",
        headers: sameOriginHeaders(ownerCookie),
      });
      expect(delRes.status).toBe(200);
      expect((await delRes.json()) as ConsoleScheduleDeleteResponse).toEqual({
        deleted: true,
        id: schedule.id,
      });

      const afterDel = await SELF.fetch(baseUrl, { headers: sameOriginHeaders(ownerCookie) });
      expect(((await afterDel.json()) as ConsoleDatabaseSchedulesResponse).schedules).toEqual([]);
    } finally {
      restore();
    }
  });

  it("executes a real stored binding inside the Worker Loader isolate via manual Run now and records history", { timeout: 30_000 }, async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const { dbMeta, ownerCookie, ownerAuth, db } = await setupConsoleDatabase("manual-run");
      const baseUrl = `${APP_ORIGIN}/api/console/sites/${encodeURIComponent(dbMeta.id)}/schedules`;

      // Seed tasks and install binding
      await db.createRecord(ownerAuth, "tasks", { status: "open", title: "Ship Wave 29B" }, { id: "t1" });
      await db.createRecord(ownerAuth, "tasks", { status: "open", title: "Verify tests" }, { id: "t2" });
      await db.createRecord(ownerAuth, "tasks", { status: "done", title: "Already done" }, { id: "t3" });
      await deployTestConfigDo(db, ownerAuth, {
        bindings: {
          ROLLUPS: { description: "Task rollups.", source: ROLLUP_BINDING_SOURCE },
        },
      });

      const createRes = await SELF.fetch(baseUrl, {
        method: "POST",
        headers: sameOriginHeaders(ownerCookie, true),
        body: JSON.stringify({
          name: "Weekly rollup",
          bindingName: "ROLLUPS",
          method: "summarize",
          args: ["weekly", 42],
          schedule: "every 1h",
        }),
      });
      expect(createRes.status).toBe(201);
      const { schedule } = (await createRes.json()) as ConsoleScheduleMutationResponse;

      // Trigger manual "Run now"
      const runRes = await SELF.fetch(`${baseUrl}/${encodeURIComponent(schedule.id)}/run`, {
        method: "POST",
        headers: sameOriginHeaders(ownerCookie),
      });
      expect(runRes.status).toBe(200);
      expect(runRes.headers.get("Cache-Control")).toBe("no-store");
      const runPayload = (await runRes.json()) as ConsoleScheduleRunNowResponse;

      expect(runPayload.run).toMatchObject({
        scheduleId: schedule.id,
        trigger: "manual",
        status: "ok",
        errorMessage: null,
      });
      expect(runPayload.run.durationMs).toBeGreaterThanOrEqual(0);
      expect(JSON.parse(runPayload.run.resultPreview!)).toEqual({
        label: "weekly",
        openCount: 2,
        bonus: 42,
        callerType: "service",
      });
      expect(runPayload.schedule.lastStatus).toBe("ok");
      expect(runPayload.schedule.lastError).toBeNull();
      expect(runPayload.schedule.lastRunAt).toBeTruthy();

      // Verify the binding actually mutated the database!
      const rollupDoc = (await db.getRecord(ownerAuth, "rollups/latest")) as RecordEnvelope | null;
      expect(rollupDoc?.data).toEqual({
        label: "weekly",
        openCount: 2,
        bonus: 42,
        runs: 1,
        callerType: "service",
      });

      // Verify GET /runs returns the recorded manual run
      const historyRes = await SELF.fetch(
        `${baseUrl}/${encodeURIComponent(schedule.id)}/runs?limit=10`,
        { headers: sameOriginHeaders(ownerCookie) },
      );
      expect(historyRes.status).toBe(200);
      const { runs } = (await historyRes.json()) as ConsoleScheduleRunsResponse;
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({
        id: runPayload.run.id,
        trigger: "manual",
        status: "ok",
      });
    } finally {
      restore();
    }
  });

  it("records error runs and emits an Inbox notification to database owners when a scheduled binding fails", { timeout: 30_000 }, async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const { dbMeta, ownerCookie, ownerUid, ownerAuth, db } =
        await setupConsoleDatabase("failing-run");
      const baseUrl = `${APP_ORIGIN}/api/console/sites/${encodeURIComponent(dbMeta.id)}/schedules`;

      await deployTestConfigDo(db, ownerAuth, {
        bindings: {
          ROLLUPS: { description: "Task rollups.", source: ROLLUP_BINDING_SOURCE },
        },
      });

      const createRes = await SELF.fetch(baseUrl, {
        method: "POST",
        headers: sameOriginHeaders(ownerCookie, true),
        body: JSON.stringify({
          name: "Nightly billing sync",
          bindingName: "ROLLUPS",
          method: "failAlways",
          args: ["upstream billing timeout"],
          schedule: "every 30m",
        }),
      });
      expect(createRes.status).toBe(201);
      const { schedule } = (await createRes.json()) as ConsoleScheduleMutationResponse;

      const runRes = await SELF.fetch(`${baseUrl}/${encodeURIComponent(schedule.id)}/run`, {
        method: "POST",
        headers: sameOriginHeaders(ownerCookie),
      });
      expect(runRes.status).toBe(200);
      const { schedule: updated, run } = (await runRes.json()) as ConsoleScheduleRunNowResponse;

      expect(run.status).toBe("error");
      expect(run.errorMessage).toContain("upstream billing timeout");
      expect(run.resultPreview).toBeNull();
      expect(updated.lastStatus).toBe("error");
      expect(updated.lastError).toContain("upstream billing timeout");

      // Owner receives an unread Inbox notification linking back to the Bindings inspector
      const ownerMember = env.MEMBER_DO.getByName(doNames.member(dbMeta.orgId, ownerUid));
      const unread = await ownerMember.queryInbox({ filter: "unread" });
      const failureNotif = unread.events.find(
        (ev) => ev.kind === "notification" && ev.title === 'Scheduled job "Nightly billing sync" failed',
      );
      expect(failureNotif).toBeTruthy();
      expect(failureNotif!.body).toContain("upstream billing timeout");
      expect(failureNotif!.href).toBe(`/console/sites/${encodeURIComponent(dbMeta.id)}/bindings`);
    } finally {
      restore();
    }
  });

  it("executes due schedules in runDueSchedules, advances nextRunAt without double-running, and cleans up on purge", { timeout: 30_000 }, async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const { dbMeta, ownerCookie, ownerAuth, db } = await setupConsoleDatabase("due-alarm");
      const baseUrl = `${APP_ORIGIN}/api/console/sites/${encodeURIComponent(dbMeta.id)}/schedules`;

      await db.createRecord(ownerAuth, "tasks", { status: "open", title: "Task A" }, { id: "t1" });
      await deployTestConfigDo(db, ownerAuth, {
        bindings: {
          ROLLUPS: { description: "Task rollups.", source: ROLLUP_BINDING_SOURCE },
        },
      });

      // Create an active schedule and a paused schedule
      const activeRes = await SELF.fetch(baseUrl, {
        method: "POST",
        headers: sameOriginHeaders(ownerCookie, true),
        body: JSON.stringify({
          name: "Every 15m sync",
          bindingName: "ROLLUPS",
          method: "summarize",
          args: ["alarm-tick", 7],
          schedule: "every 15m",
          enabled: true,
        }),
      });
      expect(activeRes.status).toBe(201);
      const active = ((await activeRes.json()) as ConsoleScheduleMutationResponse).schedule;

      const pausedRes = await SELF.fetch(baseUrl, {
        method: "POST",
        headers: sameOriginHeaders(ownerCookie, true),
        body: JSON.stringify({
          name: "Paused sync",
          bindingName: "ROLLUPS",
          method: "summarize",
          args: ["paused", 0],
          schedule: "every 5m",
          enabled: false,
        }),
      });
      expect(pausedRes.status).toBe(201);

      const firstDueMs = Date.parse(active.nextRunAt!);
      expect(Number.isFinite(firstDueMs)).toBe(true);

      // Before due time -> 0 executed
      expect(await db.runDueSchedules(firstDueMs - 60_000)).toEqual({ executed: 0 });
      expect(await db.getRecord(ownerAuth, "rollups/latest")).toBeNull();

      // At due time -> executes the active schedule once and advances nextRunAt
      expect(await db.runDueSchedules(firstDueMs)).toEqual({ executed: 1 });
      const rollupDoc = (await db.getRecord(ownerAuth, "rollups/latest")) as RecordEnvelope | null;
      expect(rollupDoc?.data).toMatchObject({
        label: "alarm-tick",
        openCount: 1,
        bonus: 7,
        runs: 1,
      });

      // Verify nextRunAt moved strictly forward and calling runDueSchedules right after does NOT double-run
      const listed = (await db.listSchedules(ownerAuth)) as unknown as BindingSchedule[];
      const refreshed = listed.find((s) => s.id === active.id)!;
      const secondDueMs = Date.parse(refreshed.nextRunAt!);
      expect(secondDueMs).toBe(firstDueMs + 15 * 60_000);
      expect(refreshed.lastStatus).toBe("ok");

      expect(await db.runDueSchedules(firstDueMs + 1_000)).toEqual({ executed: 0 });
      const rollupStillOnce = (await db.getRecord(ownerAuth, "rollups/latest")) as RecordEnvelope | null;
      expect(rollupStillOnce?.data.runs).toBe(1);

      // Verify alarm run history recorded trigger: "alarm"
      const runs = await db.listScheduleRuns(ownerAuth, active.id);
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({ trigger: "alarm", status: "ok" });

      // Verify purgeAllData removes schedule rows and run rows
      await db.purgeAllData();
      const counts = await runInDurableObject(db, (_instance, state) => ({
        schedules: state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM _binding_schedules").one().n,
        runs: state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM _binding_schedule_runs").one().n,
      }));
      expect(counts).toEqual({ schedules: 0, runs: 0 });
    } finally {
      restore();
    }
  });

  it("verifies binding methods, uses prototype-safe args, records creator attribution, and pauses bad expressions or revoked creators (M2, L2)", { timeout: 30_000 }, async () => {
    // Prototype-safe args encoding in generated runner source
    const runnerSrc = buildScheduleRunnerSource("ROLLUPS", "summarize", [
      JSON.parse('{"__proto__":{"polluted":true},"ok":1}'),
    ]);
    expect(runnerSrc).toContain("JSON.parse(");
    expect(() => buildScheduleRunnerSource("ROLLUPS", "then", [])).toThrow(/Invalid binding method/);
    expect(() => buildScheduleRunnerSource("ROLLUPS", "fetch", [])).toThrow(/Invalid binding method/);

    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const { dbMeta, ownerCookie, ownerUid, ownerAuth, db } =
        await setupConsoleDatabase("safety");
      const baseUrl = `${APP_ORIGIN}/api/console/sites/${encodeURIComponent(dbMeta.id)}/schedules`;

      const bindingWithReservedNames = `export default class Rollups {
        async summarize(): Promise<{ ok: true }> { return { ok: true }; }
        async failAlways(reason: string): Promise<never> { throw new Error(reason); }
        async then(): Promise<string> { return "nope"; }
        async fetch(): Promise<string> { return "nope"; }
      }`;
      await deployTestConfigDo(db, ownerAuth, {
        bindings: {
          ROLLUPS: { description: "Safety test binding.", source: bindingWithReservedNames },
        },
      });

      // Method verification rejects then, fetch, and non-existent methods
      for (const badMethod of ["then", "fetch", "doesNotExist"]) {
        const res = await SELF.fetch(baseUrl, {
          method: "POST",
          headers: sameOriginHeaders(ownerCookie, true),
          body: JSON.stringify({
            name: `Bad ${badMethod}`,
            bindingName: "ROLLUPS",
            method: badMethod,
            schedule: "every 15m",
          }),
        });
        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({ error: { code: "INVALID_QUERY" } });
      }

      // Create a schedule and verify creator attribution + audit details
      const createRes = await SELF.fetch(baseUrl, {
        method: "POST",
        headers: sameOriginHeaders(ownerCookie, true),
        body: JSON.stringify({
          name: "Creator owned job",
          bindingName: "ROLLUPS",
          method: "summarize",
          schedule: "every 1h",
        }),
      });
      expect(createRes.status).toBe(201);
      const created = ((await createRes.json()) as ConsoleScheduleMutationResponse).schedule;

      // PATCH with invalid method must also be rejected
      const badPatch = await SELF.fetch(`${baseUrl}/${encodeURIComponent(created.id)}`, {
        method: "PATCH",
        headers: sameOriginHeaders(ownerCookie, true),
        body: JSON.stringify({ method: "missingMethod" }),
      });
      expect(badPatch.status).toBe(400);
      expect(await badPatch.json()).toMatchObject({ error: { code: "INVALID_QUERY" } });

      const metaRow = await runInDurableObject(db, (_instance, state) =>
        state.storage.sql
          .exec<{ created_by: string | null; created_by_org_admin: number; consecutive_failures: number }>(
            "SELECT created_by, created_by_org_admin, consecutive_failures FROM _binding_schedules WHERE id = ?",
            created.id,
          )
          .one(),
      );
      expect(metaRow).toEqual({
        created_by: ownerUid,
        created_by_org_admin: 0,
        consecutive_failures: 0,
      });

      const auditPage = (await db.queryAuditLog(ownerAuth, { limit: 10 })) as unknown as AuditLogQueryResponse;
      const createAudit = auditPage.entries.find(
        (entry) => entry.resourceId === created.id && entry.details?.scheduleOperation === "create",
      );
      expect(createAudit?.details?.createdBy).toBe(ownerUid);

      // Invalid schedule expression during runDueSchedules pauses schedule instead of leaving zombie
      const badExprCreate = await SELF.fetch(baseUrl, {
        method: "POST",
        headers: sameOriginHeaders(ownerCookie, true),
        body: JSON.stringify({
          name: "Bad expr job",
          bindingName: "ROLLUPS",
          method: "summarize",
          schedule: "every 15m",
        }),
      });
      expect(badExprCreate.status).toBe(201);
      const badExpr = ((await badExprCreate.json()) as ConsoleScheduleMutationResponse).schedule;
      const dueNow = Date.parse(badExpr.nextRunAt!);
      await runInDurableObject(db, (_instance, state) => {
        state.storage.sql.exec(
          "UPDATE _binding_schedules SET schedule_expr = 'not-a-cron' WHERE id = ?",
          badExpr.id,
        );
      });
      await db.runDueSchedules(dueNow);
      const badExprRow = await runInDurableObject(db, (_instance, state) =>
        state.storage.sql
          .exec<{ enabled: number; next_run_at: number | null; last_error: string | null }>(
            "SELECT enabled, next_run_at, last_error FROM _binding_schedules WHERE id = ?",
            badExpr.id,
          )
          .one(),
      );
      expect(badExprRow.enabled).toBe(0);
      expect(badExprRow.next_run_at).toBeNull();
      expect(badExprRow.last_error).toContain("Paused: could not compute next run time");

      // Creator ownership revocation pauses alarm runs without executing the binding
      const ownedDue = Date.parse(created.nextRunAt!);
      await runInDurableObject(db, (_instance, state) => {
        state.storage.sql.exec("DELETE FROM _db_roles WHERE principal_id = ?", ownerUid);
      });

      await db.runDueSchedules(ownedDue);
      const revokedRow = await runInDurableObject(db, (_instance, state) =>
        state.storage.sql
          .exec<{ enabled: number; next_run_at: number | null; last_status: string | null; last_error: string | null }>(
            "SELECT enabled, next_run_at, last_status, last_error FROM _binding_schedules WHERE id = ?",
            created.id,
          )
          .one(),
      );
      expect(revokedRow).toEqual({
        enabled: 0,
        next_run_at: null,
        last_status: "error",
        last_error: "Paused: creator is no longer a database owner",
      });
    } finally {
      restore();
    }
  });

  it("auto-pauses after 5 consecutive failures, alerts owners once, and resets failure count on re-enable (L2)", { timeout: 30_000 }, async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const { dbMeta, ownerCookie, ownerUid, ownerAuth, db } =
        await setupConsoleDatabase("autopause");
      const baseUrl = `${APP_ORIGIN}/api/console/sites/${encodeURIComponent(dbMeta.id)}/schedules`;

      await deployTestConfigDo(db, ownerAuth, {
        bindings: {
          ROLLUPS: { description: "Task rollups.", source: ROLLUP_BINDING_SOURCE },
        },
      });

      const failCreateRes = await SELF.fetch(baseUrl, {
        method: "POST",
        headers: sameOriginHeaders(ownerCookie, true),
        body: JSON.stringify({
          name: "Flaky sync",
          bindingName: "ROLLUPS",
          method: "failAlways",
          args: ["boom"],
          schedule: "every 15m",
        }),
      });
      expect(failCreateRes.status).toBe(201);
      const flaky = ((await failCreateRes.json()) as ConsoleScheduleMutationResponse).schedule;

      // Seed 3 prior consecutive failures so the 4th stays enabled and the 5th auto-pauses.
      await runInDurableObject(db, (_instance, state) => {
        state.storage.sql.exec(
          "UPDATE _binding_schedules SET consecutive_failures = 3 WHERE id = ?",
          flaky.id,
        );
      });

      const fourthRes = await SELF.fetch(`${baseUrl}/${encodeURIComponent(flaky.id)}/run`, {
        method: "POST",
        headers: sameOriginHeaders(ownerCookie),
      });
      expect(fourthRes.status).toBe(200);
      const fourthBody = (await fourthRes.json()) as ConsoleScheduleRunNowResponse;
      expect(fourthBody.schedule.enabled).toBe(true);

      const fifthRes = await SELF.fetch(`${baseUrl}/${encodeURIComponent(flaky.id)}/run`, {
        method: "POST",
        headers: sameOriginHeaders(ownerCookie),
      });
      expect(fifthRes.status).toBe(200);
      const fifthBody = (await fifthRes.json()) as ConsoleScheduleRunNowResponse;
      expect(fifthBody.schedule.enabled).toBe(false);
      expect(fifthBody.schedule.nextRunAt).toBeNull();

      const ownerMember = env.MEMBER_DO.getByName(doNames.member(dbMeta.orgId, ownerUid));
      const unreadAfterPause = await ownerMember.queryInbox({ filter: "unread" });
      expect(
        unreadAfterPause.events.some(
          (ev) => ev.title === 'Scheduled job "Flaky sync" paused after 5 consecutive failures',
        ),
      ).toBe(true);

      // Re-enabling resets consecutive_failures to 0
      const reenableRes = await SELF.fetch(`${baseUrl}/${encodeURIComponent(flaky.id)}`, {
        method: "PATCH",
        headers: sameOriginHeaders(ownerCookie, true),
        body: JSON.stringify({ enabled: true }),
      });
      expect(reenableRes.status).toBe(200);
      const resetFailures = await runInDurableObject(db, (_instance, state) =>
        state.storage.sql
          .exec<{ consecutive_failures: number }>(
            "SELECT consecutive_failures FROM _binding_schedules WHERE id = ?",
            flaky.id,
          )
          .one().consecutive_failures,
      );
      expect(resetFailures).toBe(0);
    } finally {
      restore();
    }
  });

  it("pauses scheduled bindings when a creator org admin is demoted to regular member (M1)", { timeout: 30_000 }, async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const bouncerOrgId = "org_sched_demoted_admin";
      const creatorSub = "sub_sched_db_creator_m1";
      const adminSub = "sub_sched_org_admin_m1";

      const creatorCookie = await fakeBouncer.signIn({
        id_token: fakeBouncer.signIdToken({
          sub: creatorSub,
          name: "Casey Creator",
          org_id: bouncerOrgId,
          org_name: "Demoted Admin Org",
          role: "member",
          roles: ["member"],
          permissions: ["site:manage"],
        }),
      });
      const adminCookie = await fakeBouncer.signIn({
        id_token: fakeBouncer.signIdToken({
          sub: adminSub,
          name: "Alex Admin",
          org_id: bouncerOrgId,
          org_name: "Demoted Admin Org",
          role: "admin",
          roles: ["admin"],
          permissions: ["site:manage"],
        }),
      });

      const createDbRes = await SELF.fetch(`${APP_ORIGIN}/api/console/sites`, {
        method: "POST",
        headers: sameOriginHeaders(creatorCookie, true),
        body: JSON.stringify({ name: "Demoted Admin DB" }),
      });
      expect(createDbRes.status).toBe(201);
      const dbMeta = (await createDbRes.json()) as { id: string; orgId: string; name: string };
      const creatorUid = await deriveUserId(BOUNCER_ISSUER, creatorSub);
      const adminUid = await deriveUserId(BOUNCER_ISSUER, adminSub);
      const creatorAuth: AuthContext = {
        uid: creatorUid,
        orgId: dbMeta.orgId,
        member: { id: `mem_${dbMeta.orgId}:${creatorUid}`, roles: ["member"], siteGrants: ["*"] },
        siteRoles: ["owner"],
        principalType: "user",
        claims: { name: "Casey Creator" },
        session: null,
        agent: null,
        scopes: ["*"],
        issuer: BOUNCER_ISSUER,
        personalSession: true,
      };
      const db = env.DATABASE_DO.getByName(doNames.site(dbMeta.orgId, dbMeta.id));
      await holdAlarms(db);

      await deployTestConfigDo(db, creatorAuth, {
        bindings: {
          ROLLUPS: { description: "Task rollups.", source: ROLLUP_BINDING_SOURCE },
        },
      });

      // Org admin (NOT a direct DB owner) creates a schedule -> created_by_org_admin = 1
      const baseUrl = `${APP_ORIGIN}/api/console/sites/${encodeURIComponent(dbMeta.id)}/schedules`;
      const createRes = await SELF.fetch(baseUrl, {
        method: "POST",
        headers: sameOriginHeaders(adminCookie, true),
        body: JSON.stringify({
          name: "Admin created job",
          bindingName: "ROLLUPS",
          method: "summarize",
          args: ["admin-tick", 1],
          schedule: "every 15m",
        }),
      });
      expect(createRes.status).toBe(201);
      const created = ((await createRes.json()) as ConsoleScheduleMutationResponse).schedule;

      const beforeDemotionMeta = await runInDurableObject(db, (_instance, state) =>
        state.storage.sql
          .exec<{ created_by: string | null; created_by_org_admin: number }>(
            "SELECT created_by, created_by_org_admin FROM _binding_schedules WHERE id = ?",
            created.id,
          )
          .one(),
      );
      expect(beforeDemotionMeta).toEqual({ created_by: adminUid, created_by_org_admin: 1 });

      // While still an active org admin, the schedule runs normally
      const firstDueMs = Date.parse(created.nextRunAt!);
      expect(await db.runDueSchedules(firstDueMs)).toEqual({ executed: 1 });
      const firstRollup = (await db.getRecord(creatorAuth, "rollups/latest")) as RecordEnvelope | null;
      expect(firstRollup?.data.runs).toBe(1);

      // Demote the org admin in MemberDO from ["admin"] to ["member"]
      const adminMember = env.MEMBER_DO.getByName(doNames.member(dbMeta.orgId, adminUid));
      await adminMember.upsertMember({
        orgId: dbMeta.orgId,
        principalId: adminUid,
        principalType: "user",
        roles: ["member"],
        siteGrants: ["*"],
      });

      const refreshed = (
        (await db.listSchedules(creatorAuth)) as unknown as BindingSchedule[]
      ).find((s) => s.id === created.id)!;
      const secondDueMs = Date.parse(refreshed.nextRunAt!);

      await db.runDueSchedules(secondDueMs);

      const pausedRow = await runInDurableObject(db, (_instance, state) =>
        state.storage.sql
          .exec<{ enabled: number; next_run_at: number | null; last_status: string | null; last_error: string | null }>(
            "SELECT enabled, next_run_at, last_status, last_error FROM _binding_schedules WHERE id = ?",
            created.id,
          )
          .one(),
      );
      expect(pausedRow).toEqual({
        enabled: 0,
        next_run_at: null,
        last_status: "error",
        last_error: "Paused: creator is no longer a database owner",
      });

      // Binding method must NOT have executed after demotion
      const afterDemotionRollup = (await db.getRecord(creatorAuth, "rollups/latest")) as RecordEnvelope | null;
      expect(afterDemotionRollup?.data.runs).toBe(1);
    } finally {
      restore();
    }
  });

  it("pauses scheduled bindings when a direct DB owner is removed from the org or downgraded to guest despite surviving _db_roles row (M1)", { timeout: 30_000 }, async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const { dbMeta, ownerCookie, ownerUid, ownerAuth, db } =
        await setupConsoleDatabase("removed-member");
      const baseUrl = `${APP_ORIGIN}/api/console/sites/${encodeURIComponent(dbMeta.id)}/schedules`;

      await deployTestConfigDo(db, ownerAuth, {
        bindings: {
          ROLLUPS: { description: "Task rollups.", source: ROLLUP_BINDING_SOURCE },
        },
      });

      // Create two schedules owned by the direct DB owner
      const [resRemoved, resGuest] = await Promise.all([
        SELF.fetch(baseUrl, {
          method: "POST",
          headers: sameOriginHeaders(ownerCookie, true),
          body: JSON.stringify({
            name: "Owner job (removed member)",
            bindingName: "ROLLUPS",
            method: "summarize",
            args: ["removed", 1],
            schedule: "every 15m",
          }),
        }),
        SELF.fetch(baseUrl, {
          method: "POST",
          headers: sameOriginHeaders(ownerCookie, true),
          body: JSON.stringify({
            name: "Owner job (guest downgrade)",
            bindingName: "ROLLUPS",
            method: "summarize",
            args: ["guest", 2],
            schedule: "every 30m",
          }),
        }),
      ]);
      expect(resRemoved.status).toBe(201);
      expect(resGuest.status).toBe(201);
      const removedSched = ((await resRemoved.json()) as ConsoleScheduleMutationResponse).schedule;
      const guestSched = ((await resGuest.json()) as ConsoleScheduleMutationResponse).schedule;

      // 1. Delete the user's membership in MemberDO while leaving _db_roles owner row intact
      const ownerMember = env.MEMBER_DO.getByName(doNames.member(dbMeta.orgId, ownerUid));
      await runInDurableObject(ownerMember, (_instance, state) => {
        state.storage.sql.exec("DELETE FROM _member_meta");
      });

      const firstDueMs = Date.parse(removedSched.nextRunAt!);
      await db.runDueSchedules(firstDueMs);

      const removedRow = await runInDurableObject(db, (_instance, state) =>
        state.storage.sql
          .exec<{ enabled: number; next_run_at: number | null; last_status: string | null; last_error: string | null }>(
            "SELECT enabled, next_run_at, last_status, last_error FROM _binding_schedules WHERE id = ?",
            removedSched.id,
          )
          .one(),
      );
      expect(removedRow).toEqual({
        enabled: 0,
        next_run_at: null,
        last_status: "error",
        last_error: "Paused: creator is no longer a database owner",
      });
      expect(await db.getRecord(ownerAuth, "rollups/latest")).toBeNull();

      // 2. Downgrade membership to guest while _db_roles owner row is still present
      await ownerMember.upsertMember({
        orgId: dbMeta.orgId,
        principalId: ownerUid,
        principalType: "user",
        roles: ["guest"],
        siteGrants: [dbMeta.id],
      });

      const guestDueMs = Date.parse(guestSched.nextRunAt!);
      await db.runDueSchedules(guestDueMs);

      const guestRow = await runInDurableObject(db, (_instance, state) =>
        state.storage.sql
          .exec<{ enabled: number; next_run_at: number | null; last_status: string | null; last_error: string | null }>(
            "SELECT enabled, next_run_at, last_status, last_error FROM _binding_schedules WHERE id = ?",
            guestSched.id,
          )
          .one(),
      );
      expect(guestRow).toEqual({
        enabled: 0,
        next_run_at: null,
        last_status: "error",
        last_error: "Paused: creator is no longer a database owner",
      });
      expect(await db.getRecord(ownerAuth, "rollups/latest")).toBeNull();
    } finally {
      restore();
    }
  });

  it("honors active team-inherited owner grants and pauses when creator is removed from that team (M1)", { timeout: 30_000 }, async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const { dbMeta, memberCookie, ownerAuth, db } = await setupConsoleDatabase("team-owner");
      const memberMe = await (
        await SELF.fetch(`${APP_ORIGIN}/auth/me`, { headers: sameOriginHeaders(memberCookie) })
      ).json<{ user: { id: string } }>();
      const memberUid = memberMe.user.id;
      const org = env.ORG_DO.getByName(doNames.org(dbMeta.orgId));

      await deployTestConfigDo(db, ownerAuth, {
        bindings: {
          ROLLUPS: { description: "Task rollups.", source: ROLLUP_BINDING_SOURCE },
        },
      });

      // Grant owner role to a team and add Maya Member to it
      const team = await org.createTeam({ name: "Platform", slug: "platform" });
      await org.addTeamMember({ teamId: team.id, userId: memberUid, role: "member" });
      await db.setPrincipalRoles(ownerAuth, team.id, ["owner"]);

      const baseUrl = `${APP_ORIGIN}/api/console/sites/${encodeURIComponent(dbMeta.id)}/schedules`;
      const createRes = await SELF.fetch(baseUrl, {
        method: "POST",
        headers: sameOriginHeaders(memberCookie, true),
        body: JSON.stringify({
          name: "Team owner job",
          bindingName: "ROLLUPS",
          method: "summarize",
          args: ["team-tick", 3],
          schedule: "every 15m",
        }),
      });
      expect(createRes.status).toBe(201);
      const created = ((await createRes.json()) as ConsoleScheduleMutationResponse).schedule;

      // Active team member -> executes normally
      const firstDueMs = Date.parse(created.nextRunAt!);
      expect(await db.runDueSchedules(firstDueMs)).toEqual({ executed: 1 });
      const firstRollup = (await db.getRecord(ownerAuth, "rollups/latest")) as RecordEnvelope | null;
      expect(firstRollup?.data.runs).toBe(1);

      // Remove member from the owner team -> next alarm tick pauses without executing
      await org.removeTeamMember({ teamId: team.id, userId: memberUid });
      const refreshed = (
        (await db.listSchedules(ownerAuth)) as unknown as BindingSchedule[]
      ).find((s) => s.id === created.id)!;
      const secondDueMs = Date.parse(refreshed.nextRunAt!);

      await db.runDueSchedules(secondDueMs);
      const pausedRow = await runInDurableObject(db, (_instance, state) =>
        state.storage.sql
          .exec<{ enabled: number; next_run_at: number | null; last_status: string | null; last_error: string | null }>(
            "SELECT enabled, next_run_at, last_status, last_error FROM _binding_schedules WHERE id = ?",
            created.id,
          )
          .one(),
      );
      expect(pausedRow).toEqual({
        enabled: 0,
        next_run_at: null,
        last_status: "error",
        last_error: "Paused: creator is no longer a database owner",
      });
      const afterRemovalRollup = (await db.getRecord(ownerAuth, "rollups/latest")) as RecordEnvelope | null;
      expect(afterRemovalRollup?.data.runs).toBe(1);
    } finally {
      restore();
    }
  });

  it("auto-pauses scheduled binding when creator's siteGrants no longer include the database (M1)", { timeout: 30_000 }, async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const { dbMeta, ownerCookie, ownerAuth, db } = await setupConsoleDatabase("dbgrants-revoked");
      const ownerMe = await (
        await SELF.fetch(`${APP_ORIGIN}/auth/me`, { headers: sameOriginHeaders(ownerCookie) })
      ).json<{ user: { id: string } }>();
      const ownerUid = ownerMe.user.id;

      await deployTestConfigDo(db, ownerAuth, {
        bindings: {
          ROLLUPS: { description: "Task rollups.", source: ROLLUP_BINDING_SOURCE },
        },
      });

      const baseUrl = `${APP_ORIGIN}/api/console/sites/${encodeURIComponent(dbMeta.id)}/schedules`;
      const createRes = await SELF.fetch(baseUrl, {
        method: "POST",
        headers: sameOriginHeaders(ownerCookie, true),
        body: JSON.stringify({
          name: "Grant-scoped owner job",
          bindingName: "ROLLUPS",
          method: "summarize",
          args: ["grant-tick", 2],
          schedule: "every 15m",
        }),
      });
      expect(createRes.status).toBe(201);
      const created = ((await createRes.json()) as ConsoleScheduleMutationResponse).schedule;

      // Narrow the creator's siteGrants in MemberDO so they can no longer access this database
      const memberStub = env.MEMBER_DO.getByName(doNames.member(dbMeta.orgId, ownerUid));
      await memberStub.upsertMember({
        orgId: dbMeta.orgId,
        principalId: ownerUid,
        principalType: "user",
        roles: ["member"],
        siteGrants: ["db_some_other_database"],
      });

      await db.runDueSchedules(Date.parse(created.nextRunAt!));
      const pausedRow = await runInDurableObject(db, (_instance, state) =>
        state.storage.sql
          .exec<{ enabled: number; next_run_at: number | null; last_status: string | null; last_error: string | null }>(
            "SELECT enabled, next_run_at, last_status, last_error FROM _binding_schedules WHERE id = ?",
            created.id,
          )
          .one(),
      );
      expect(pausedRow).toEqual({
        enabled: 0,
        next_run_at: null,
        last_status: "error",
        last_error: "Paused: creator is no longer a database owner",
      });
      expect(await db.getRecord(ownerAuth, "rollups/latest")).toBeNull();
    } finally {
      restore();
    }
  });

  it("drops the schedules Git declared once it declares none, and keeps those made in the Console", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const { ownerAuth, db } = await setupConsoleDatabase("from-git");
      const names = async () => ((await db.listSchedules(ownerAuth)) as BindingSchedule[]).map(({ name }) => name);
      const call = { bindingName: "ROLLUPS", method: "summarize", args: ["x", 1], schedule: "every 1h" };
      await deployTestConfigDo(db, ownerAuth, {
        bindings: { ROLLUPS: { description: "Task rollups.", source: ROLLUP_BINDING_SOURCE } },
        schedules: [{ name: "declared", ...call }],
      });
      await db.createSchedule(ownerAuth, { name: "by hand", ...call });
      const manifest = { bindings: { ROLLUPS: { description: "Task rollups.", source: "bindings/rollups.ts" } } };
      await deployTestConfigDo(db, ownerAuth, { files: { "flamingo.jsonc": JSON.stringify(manifest) } });
      expect(await names()).toEqual(["by hand"]);
    } finally {
      restore();
    }
  });
});
