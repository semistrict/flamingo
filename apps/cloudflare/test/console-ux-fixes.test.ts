import { describe, expect, it } from "vitest";
import { doNames, type InboxEvent } from "@flamingo/protocol";
import { env } from "./env.ts";
import { setup } from "./code-setup.ts";
import { dayBucketLabel } from "../src/lib/relative-time.ts";
import {
  buildLoginReturnUrl,
  buildOrgThemePayload,
  mergeInboxLivePage,
  reconcileInboxEventRollback,
} from "../src/components/console-ux-helpers.ts";

function makeEvent(seq: number, overrides: Partial<InboxEvent> = {}): InboxEvent {
  return {
    seq,
    id: `event_${seq}`,
    kind: "notification",
    databaseId: "db_1",
    databaseName: "Primary DB",
    title: `Event ${seq}`,
    body: null,
    href: `/console/databases/db_1?tab=rules`,
    actor: null,
    details: {},
    repeatCount: 1,
    readAt: null,
    archivedAt: null,
    createdAt: "2026-12-18T00:00:00.000Z",
    ts: Date.parse("2026-12-18T00:00:00.000Z"),
    ...overrides,
  };
}

describe("Console UX fixes — pure helpers", () => {
  it("buckets inbox events by local calendar midnight across timezones", () => {
    // Reference: 2026-12-18T02:00:00Z
    // In UTC-8 (tzOffsetMinutes = 480): local time is 2026-12-17 18:00 (still Dec 17).
    // An event at 2026-12-17T23:00:00Z (15:00 local on Dec 17) must be "Today", not "Yesterday".
    const refMs = Date.parse("2026-12-18T02:00:00.000Z");
    const sameLocalAfternoon = Date.parse("2026-12-17T23:00:00.000Z");
    const prevLocalEvening = Date.parse("2026-12-17T06:00:00.000Z"); // 22:00 local on Dec 16
    const fourDaysAgo = Date.parse("2026-12-13T18:00:00.000Z");
    const tenDaysAgo = Date.parse("2026-12-07T18:00:00.000Z");

    expect(dayBucketLabel(sameLocalAfternoon, refMs, 480)).toBe("Today");
    expect(dayBucketLabel(prevLocalEvening, refMs, 480)).toBe("Yesterday");
    expect(dayBucketLabel(fourDaysAgo, refMs, 480)).toBe("This week");
    expect(dayBucketLabel(tenDaysAgo, refMs, 480)).toBe("Earlier");

    // Same timestamps in UTC (tzOffsetMinutes = 0): 2026-12-17T23:00Z is Yesterday relative to 2026-12-18T02:00Z.
    expect(dayBucketLabel(sameLocalAfternoon, refMs, 0)).toBe("Yesterday");

    // In UTC+9 (tzOffsetMinutes = -540): 2026-12-17T16:00Z is 2026-12-18 01:00 local (Today).
    const refTokyoMs = Date.parse("2026-12-17T16:30:00.000Z");
    const justAfterTokyoMidnight = Date.parse("2026-12-17T15:05:00.000Z"); // 00:05 Dec 18 JST
    const justBeforeTokyoMidnight = Date.parse("2026-12-17T14:55:00.000Z"); // 23:55 Dec 17 JST
    expect(dayBucketLabel(justAfterTokyoMidnight, refTokyoMs, -540)).toBe("Today");
    expect(dayBucketLabel(justBeforeTokyoMidnight, refTokyoMs, -540)).toBe("Yesterday");
  });

  it("merges live inbox updates without collapsing loaded pagination", () => {
    // User loaded page 1 (seqs 10..7) and page 2 (seqs 6..3), nextBeforeSeq = 3.
    const prev = [10, 9, 8, 7, 6, 5, 4, 3].map((s) => makeEvent(s));
    // Two new events arrive (12, 11); top-page refresh returns [12, 11, 10, 9] with nextBeforeSeq = 9.
    const incoming = [12, 11, 10, 9].map((s) => makeEvent(s));

    const merged = mergeInboxLivePage(prev, 3, incoming, 9, true);
    expect(merged.events.map((e) => e.seq)).toEqual([12, 11, 10, 9, 8, 7, 6, 5, 4, 3]);
    expect(merged.nextBeforeSeq).toBe(3);
    expect(merged.hasLoadedMore).toBe(true);

    // On page 1 (hasLoadedMore = false), live refresh replaces cleanly.
    const pageOne = mergeInboxLivePage([10, 9].map((s) => makeEvent(s)), 9, incoming, 9, false);
    expect(pageOne.events.map((e) => e.seq)).toEqual([12, 11, 10, 9]);
    expect(pageOne.nextBeforeSeq).toBe(9);
    expect(pageOne.hasLoadedMore).toBe(false);
  });

  it.each([null, 1])("keeps the fresh inbox cursor when a burst skips the loaded pages (old cursor %s)", (cursor) => {
    const prev = Array.from({ length: 80 }, (_, i) => makeEvent(80 - i));
    const incoming = Array.from({ length: 40 }, (_, i) => makeEvent(130 - i));
    expect(mergeInboxLivePage(prev, cursor, incoming, 91, true)).toEqual({
      events: incoming,
      nextBeforeSeq: 91,
      hasLoadedMore: false,
    });
  });

  it("reconciles failed optimistic event mutations without clobbering newer live items", () => {
    const ev10 = makeEvent(10, { readAt: null });
    const ev11 = makeEvent(11, { readAt: null }); // arrived live while ev10 mutation was in flight
    const ev9 = makeEvent(9, { readAt: null });

    // Simulate ev10 was optimistically removed from unread list, ev11 arrived, then ev10 failed.
    const afterFailure = reconcileInboxEventRollback([ev11, ev9], ev10, {
      restoredReadAt: null,
      shouldBeVisible: true,
    });
    expect(afterFailure.map((e) => e.seq)).toEqual([11, 10, 9]);
    expect(afterFailure.find((e) => e.id === ev10.id)?.readAt).toBeNull();

    // If user switched tabs before failure returned, do not inject ev10 into the new view.
    const afterTabSwitch = reconcileInboxEventRollback([ev11], ev10, {
      restoredReadAt: null,
      shouldBeVisible: false,
    });
    expect(afterTabSwitch.map((e) => e.seq)).toEqual([11]);
  });

  it("preserves CLI/MCP stylesheets when saving org theme from the settings form", () => {
    const payload = buildOrgThemePayload(
      {
        appearance: "system",
        darkColors: { primary: "#ff5588" },
        lightColors: { primary: "#cc2255" },
        fontSans: "",
        fontMono: "",
        googleFonts: "",
        radius: "0.5rem",
        guidelines: "Keep it crisp.",
        customCss: "",
      },
      {
        appearance: "dark",
        stylesheets: ["@acme/tokens/dist/tokens.css", "@acme/theme/base.css"],
      },
    );

    expect(payload.appearance).toBe("system");
    expect(payload.darkColors).toEqual({ primary: "#ff5588" });
    expect(payload.lightColors).toEqual({ primary: "#cc2255" });
    expect(payload.stylesheets).toEqual(["@acme/tokens/dist/tokens.css", "@acme/theme/base.css"]);
  });

  it("preserves full deep-link query params in login redirect URLs", () => {
    expect(
      buildLoginReturnUrl("/console/databases/db_123", "?tab=rules&collection=users/u_1/posts"),
    ).toBe(
      `/auth/login?return_to=${encodeURIComponent("/console/databases/db_123?tab=rules&collection=users/u_1/posts")}`,
    );
    expect(buildLoginReturnUrl("/console/settings", "?tab=appearance")).toBe(
      `/auth/login?return_to=${encodeURIComponent("/console/settings?tab=appearance")}`,
    );
    expect(buildLoginReturnUrl("/console/settings", "", { tab: "agents" })).toBe(
      `/auth/login?return_to=${encodeURIComponent("/console/settings?tab=agents")}`,
    );
    expect(buildLoginReturnUrl("/console/settings", "")).toBe(
      `/auth/login?return_to=${encodeURIComponent("/console/settings")}`,
    );
  });
});

describe("Inbox database-scoped bulk mark-read and archive", () => {
  it("scopes markInboxRead and archiveInbox to databaseId when provided", async () => {
    const t = await setup("inbox-db-filter-bulk");
    const orgId = t.owner.orgId;
    const memberStub = env.MEMBER_DO.getByName(doNames.member(orgId, t.owner.uid!));

    const dbA = "db_alpha_app";
    const dbB = "db_beta_app";

    // setup() database creation no longer emits low-level inbox noise; seed an explicit baseline
    // read notification for t.databaseId so we can verify archiving dbA leaves both dbB and
    // t.databaseId completely untouched.
    expect((await memberStub.queryInbox({ filter: "all" })).events).toHaveLength(0);
    await memberStub.appendInboxEvent({
      kind: "notification",
      databaseId: t.databaseId,
      databaseName: "Baseline",
      title: "Baseline notification",
      markRead: true,
    });
    const baselineSetup = await memberStub.queryInbox({ filter: "all" });
    expect(baselineSetup.events).toHaveLength(1);
    expect(baselineSetup.events.every((e) => e.databaseId === t.databaseId && e.readAt !== null)).toBe(true);

    await memberStub.appendInboxEvent({
      kind: "notification",
      databaseId: dbA,
      databaseName: "Alpha",
      title: "Alpha 1",
      markRead: false,
    });
    await memberStub.appendInboxEvent({
      kind: "notification",
      databaseId: dbA,
      databaseName: "Alpha",
      title: "Alpha 2",
      markRead: false,
    });
    await memberStub.appendInboxEvent({
      kind: "notification",
      databaseId: dbB,
      databaseName: "Beta",
      title: "Beta 1",
      markRead: false,
    });

    // Mark all read ONLY for dbA -> dbB stays unread
    const markedA = await memberStub.markInboxRead({ all: true, databaseId: dbA });
    expect(markedA.updated).toBe(2);
    expect(markedA.unreadCount).toBe(1);

    const unreadAfterMarkA = await memberStub.queryInbox({ filter: "unread" });
    expect(unreadAfterMarkA.events.map((e) => e.databaseId)).toEqual([dbB]);

    // Add a read event in dbB too so both dbA and dbB have read events
    await memberStub.appendInboxEvent({
      kind: "notification",
      databaseId: dbB,
      databaseName: "Beta",
      title: "Beta read",
      markRead: true,
    });

    // Archive read ONLY for dbA -> dbB's events and setup()'s t.databaseId events remain unarchived
    const archivedA = await memberStub.archiveInbox({ allRead: true, databaseId: dbA });
    expect(archivedA.updated).toBe(2);
    expect(archivedA.unreadCount).toBe(1);

    const activeAll = await memberStub.queryInbox({ filter: "all" });
    expect(activeAll.events.some((e) => e.databaseId === dbA)).toBe(false);
    expect(activeAll.events.filter((e) => e.databaseId === dbB)).toHaveLength(2);
    expect(activeAll.events.filter((e) => e.databaseId === t.databaseId).map((e) => e.id)).toEqual(
      baselineSetup.events.map((e) => e.id),
    );
    expect(activeAll.events).toHaveLength(2 + baselineSetup.events.length);

    const archived = await memberStub.queryInbox({ filter: "archived" });
    expect(archived.events.every((e) => e.databaseId === dbA)).toBe(true);
    expect(archived.events).toHaveLength(2);
  });
});
