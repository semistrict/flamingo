import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { doNames, type Team } from "@flamingo/protocol";
import type {
  DatabaseShareState,
  ResolvedTeamDetails,
  ResolvedTeamMember,
} from "../src/api/console-databases-api.ts";
import { deriveUserId } from "../src/bouncer.ts";
import { queryInspectorRecordsPage } from "../src/server/inspector-query.ts";
import { setup } from "./code-setup.ts";
import { env } from "./env.ts";
import { applyTestRulesDo } from "./git-site-helper.ts";
import { APP_ORIGIN, BOUNCER_ISSUER, fakeBouncer } from "./fake-bouncer.ts";

function sameOriginHeaders(cookie: string, withJson = false): Record<string, string> {
  return {
    Cookie: cookie,
    Origin: APP_ORIGIN,
    ...(withJson ? { "Content-Type": "application/json" } : {}),
  };
}

describe("Wave 4D — Console Teams, Interactive Share Popover, Self-Service Delete & Inspector Pagination/Search", () => {
  it("manages org teams via Console API with admin-only mutations, member read access, guest denial, and /settings/teams scoping", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const bouncerOrgId = "org_wave4d_teams";
      const adminSub = "sub_w4d_admin";
      const memberSub = "sub_w4d_member";
      const guestSub = "sub_w4d_guest";

      const adminCookie = await fakeBouncer.signIn({
        id_token: fakeBouncer.signIdToken({
          sub: adminSub,
          name: "Ada Admin",
          org_id: bouncerOrgId,
          org_name: "Wave4D Org",
          role: "admin",
          roles: ["admin"],
          permissions: ["db:manage"],
        }),
      });
      const memberCookie = await fakeBouncer.signIn({
        id_token: fakeBouncer.signIdToken({
          sub: memberSub,
          name: "Bob Member",
          org_id: bouncerOrgId,
          org_name: "Wave4D Org",
          role: "member",
          roles: ["member"],
          permissions: ["db:manage"],
        }),
      });
      const guestCookie = await fakeBouncer.signIn({
        id_token: fakeBouncer.signIdToken({
          sub: guestSub,
          name: "Grace Guest",
          org_id: bouncerOrgId,
          org_name: "Wave4D Org",
          role: "guest",
          roles: ["guest"],
          permissions: [],
        }),
      });

      const [adminUserId, memberUserId] = await Promise.all([
        deriveUserId(BOUNCER_ISSUER, adminSub),
        deriveUserId(BOUNCER_ISSUER, memberSub),
      ]);

      // Seed email on UserDO so resolved names + emails are verified end-to-end
      await Promise.all([
        env.USER_DO.getByName(doNames.user(adminUserId)).upsertUser({
          userId: adminUserId,
          displayName: "Ada Admin",
          email: "ada@wave4d.test",
        }),
        env.USER_DO.getByName(doNames.user(memberUserId)).upsertUser({
          userId: memberUserId,
          displayName: "Bob Member",
          email: "bob@wave4d.test",
        }),
      ]);

      fakeBouncer.onApi("GET", `/api/v1/orgs/${bouncerOrgId}/members`, () =>
        Response.json({
          object: "list",
          data: [
            { id: "mem_1", user_sub: adminSub, status: "active", role: { slug: "admin" }, roles: [{ slug: "admin" }], created_at: 1 },
            { id: "mem_2", user_sub: memberSub, status: "active", role: { slug: "member" }, roles: [{ slug: "member" }], created_at: 2 },
          ],
        }),
      );

      // Admin creates a team
      const createRes = await SELF.fetch(`${APP_ORIGIN}/api/console/teams`, {
        method: "POST",
        headers: sameOriginHeaders(adminCookie, true),
        body: JSON.stringify({
          name: "Engineering",
          slug: "engineering",
          description: "Core product engineers",
          color: "#3b82f6",
          external: false,
        }),
      });
      expect(createRes.status).toBe(201);
      const createdTeam = (await createRes.json()) as Team;
      expect(createdTeam.slug).toBe("engineering");
      expect(createdTeam.name).toBe("Engineering");

      // Have member visit once so their MEMBER_DO record is provisioned before adding to a team
      const memberInitRes = await SELF.fetch(`${APP_ORIGIN}/api/console/teams`, {
        headers: sameOriginHeaders(memberCookie),
      });
      expect(memberInitRes.status).toBe(200);

      // Admin adds member and promotes to lead
      const addMemberRes = await SELF.fetch(
        `${APP_ORIGIN}/api/console/teams/${encodeURIComponent(createdTeam.id)}/members`,
        {
          method: "POST",
          headers: sameOriginHeaders(adminCookie, true),
          body: JSON.stringify({ userId: memberUserId, role: "member" }),
        },
      );
      expect(addMemberRes.status).toBe(201);
      const addedMember = (await addMemberRes.json()) as ResolvedTeamMember;
      expect(addedMember.userId).toBe(memberUserId);
      expect(addedMember.displayName).toBe("Bob Member");
      expect(addedMember.email).toBe("bob@wave4d.test");
      expect(addedMember.role).toBe("member");

      const promoteRes = await SELF.fetch(
        `${APP_ORIGIN}/api/console/teams/${encodeURIComponent(createdTeam.id)}/members/${encodeURIComponent(memberUserId)}`,
        {
          method: "PATCH",
          headers: sameOriginHeaders(adminCookie, true),
          body: JSON.stringify({ role: "lead" }),
        },
      );
      expect(promoteRes.status).toBe(200);
      expect(((await promoteRes.json()) as ResolvedTeamMember).role).toBe("lead");

      // Non-admin non-guest member can list and inspect teams with resolved names
      const memberListRes = await SELF.fetch(`${APP_ORIGIN}/api/console/teams`, {
        headers: sameOriginHeaders(memberCookie),
      });
      expect(memberListRes.status).toBe(200);
      const memberList = (await memberListRes.json()) as { teams: Team[] };
      expect(memberList.teams.map((t) => t.id)).toContain(createdTeam.id);

      const memberDetailRes = await SELF.fetch(
        `${APP_ORIGIN}/api/console/teams/${encodeURIComponent(createdTeam.id)}`,
        { headers: sameOriginHeaders(memberCookie) },
      );
      expect(memberDetailRes.status).toBe(200);
      const detail = (await memberDetailRes.json()) as { team: ResolvedTeamDetails };
      expect(detail.team.members[0]).toMatchObject({
        userId: memberUserId,
        displayName: "Bob Member",
        email: "bob@wave4d.test",
        role: "lead",
      });

      // Non-admin member is denied on team mutations
      const memberCreateDenied = await SELF.fetch(`${APP_ORIGIN}/api/console/teams`, {
        method: "POST",
        headers: sameOriginHeaders(memberCookie, true),
        body: JSON.stringify({ name: "Rogue", slug: "rogue" }),
      });
      expect(memberCreateDenied.status).toBe(403);

      const memberPatchDenied = await SELF.fetch(
        `${APP_ORIGIN}/api/console/teams/${encodeURIComponent(createdTeam.id)}`,
        {
          method: "PATCH",
          headers: sameOriginHeaders(memberCookie, true),
          body: JSON.stringify({ name: "Hijacked" }),
        },
      );
      expect(memberPatchDenied.status).toBe(403);

      const memberDeleteDenied = await SELF.fetch(
        `${APP_ORIGIN}/api/console/teams/${encodeURIComponent(createdTeam.id)}`,
        { method: "DELETE", headers: sameOriginHeaders(memberCookie) },
      );
      expect(memberDeleteDenied.status).toBe(403);

      // Guest is denied on both listing and mutating teams
      const guestListDenied = await SELF.fetch(`${APP_ORIGIN}/api/console/teams`, {
        headers: sameOriginHeaders(guestCookie),
      });
      expect(guestListDenied.status).toBe(403);

      const guestCreateDenied = await SELF.fetch(`${APP_ORIGIN}/api/console/teams`, {
        method: "POST",
        headers: sameOriginHeaders(guestCookie, true),
        body: JSON.stringify({ name: "GuestTeam", slug: "guest-team" }),
      });
      expect(guestCreateDenied.status).toBe(403);

      // SSR route /console/settings/teams renders 200 and loads members only for teams (not /console/settings/connections)
      fakeBouncer.apiCalls.length = 0;
      const teamsPageRes = await SELF.fetch(`${APP_ORIGIN}/console/settings/teams`, {
        headers: { Cookie: adminCookie },
      });
      expect(teamsPageRes.status).toBe(200);
      expect(fakeBouncer.apiCalls.some((c) => c.path.includes("/members"))).toBe(true);
      expect(fakeBouncer.apiCalls.some((c) => c.path.includes("/clients"))).toBe(false);

      fakeBouncer.apiCalls.length = 0;
      const connPageRes = await SELF.fetch(`${APP_ORIGIN}/console/settings/connections`, {
        headers: { Cookie: adminCookie },
      });
      expect(connPageRes.status).toBe(200);
      expect(fakeBouncer.apiCalls).toEqual([]);

      // Admin updates, removes member, and deletes team
      const renameTeamRes = await SELF.fetch(
        `${APP_ORIGIN}/api/console/teams/${encodeURIComponent(createdTeam.id)}`,
        {
          method: "PATCH",
          headers: sameOriginHeaders(adminCookie, true),
          body: JSON.stringify({ name: "Platform Engineering", slug: "platform" }),
        },
      );
      expect(renameTeamRes.status).toBe(200);
      expect(((await renameTeamRes.json()) as Team).slug).toBe("platform");

      const removeMemberRes = await SELF.fetch(
        `${APP_ORIGIN}/api/console/teams/${encodeURIComponent(createdTeam.id)}/members/${encodeURIComponent(memberUserId)}`,
        { method: "DELETE", headers: sameOriginHeaders(adminCookie) },
      );
      expect(removeMemberRes.status).toBe(200);

      const deleteTeamRes = await SELF.fetch(
        `${APP_ORIGIN}/api/console/teams/${encodeURIComponent(createdTeam.id)}`,
        { method: "DELETE", headers: sameOriginHeaders(adminCookie) },
      );
      expect(deleteTeamRes.status).toBe(200);
      expect(await deleteTeamRes.json()).toEqual({ deleted: true, teamId: createdTeam.id });
    } finally {
      restore();
    }
  });

  it("shares databases with people & teams (resolved names/emails), enforces owner/guest authz, last-owner safeguard, and self-service DB delete", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const bouncerOrgId = "org_wave4d_share";
      const adminSub = "sub_share_admin";
      const ownerSub = "sub_share_owner";
      const peerSub = "sub_share_peer";
      const guestSub = "sub_share_guest";

      const adminCookie = await fakeBouncer.signIn({
        id_token: fakeBouncer.signIdToken({
          sub: adminSub,
          name: "Clara Admin",
          org_id: bouncerOrgId,
          org_name: "Share Org",
          role: "admin",
          roles: ["admin"],
          permissions: ["db:manage"],
        }),
      });
      const ownerCookie = await fakeBouncer.signIn({
        id_token: fakeBouncer.signIdToken({
          sub: ownerSub,
          name: "Owen Owner",
          org_id: bouncerOrgId,
          org_name: "Share Org",
          role: "member",
          roles: ["member"],
          permissions: ["db:manage"],
        }),
      });
      const peerCookie = await fakeBouncer.signIn({
        id_token: fakeBouncer.signIdToken({
          sub: peerSub,
          name: "Paula Peer",
          org_id: bouncerOrgId,
          org_name: "Share Org",
          role: "member",
          roles: ["member"],
          permissions: ["db:manage"],
        }),
      });
      const guestCookie = await fakeBouncer.signIn({
        id_token: fakeBouncer.signIdToken({
          sub: guestSub,
          name: "Gary Guest",
          org_id: bouncerOrgId,
          org_name: "Share Org",
          role: "guest",
          roles: ["guest"],
          permissions: [],
        }),
      });

      const [ownerUserId, peerUserId, guestUserId] = await Promise.all([
        deriveUserId(BOUNCER_ISSUER, ownerSub),
        deriveUserId(BOUNCER_ISSUER, peerSub),
        deriveUserId(BOUNCER_ISSUER, guestSub),
      ]);

      await Promise.all([
        env.USER_DO.getByName(doNames.user(ownerUserId)).upsertUser({
          userId: ownerUserId,
          displayName: "Owen Owner",
          email: "owen@share.test",
        }),
        env.USER_DO.getByName(doNames.user(peerUserId)).upsertUser({
          userId: peerUserId,
          displayName: "Paula Peer",
          email: "paula@share.test",
        }),
      ]);

      fakeBouncer.onApi("GET", `/api/v1/orgs/${bouncerOrgId}/members`, () =>
        Response.json({
          object: "list",
          data: [
            { id: "m1", user_sub: adminSub, status: "active", role: { slug: "admin" }, roles: [{ slug: "admin" }], created_at: 1 },
            { id: "m2", user_sub: ownerSub, status: "active", role: { slug: "member" }, roles: [{ slug: "member" }], created_at: 2 },
            { id: "m3", user_sub: peerSub, status: "active", role: { slug: "member" }, roles: [{ slug: "member" }], created_at: 3 },
          ],
        }),
      );

      // Admin creates a team to share with
      const teamRes = await SELF.fetch(`${APP_ORIGIN}/api/console/teams`, {
        method: "POST",
        headers: sameOriginHeaders(adminCookie, true),
        body: JSON.stringify({ name: "Design", slug: "design" }),
      });
      expect(teamRes.status).toBe(201);
      const designTeam = (await teamRes.json()) as Team;

      // Owner creates a database (automatically becomes database owner)
      const createDbRes = await SELF.fetch(`${APP_ORIGIN}/api/console/databases`, {
        method: "POST",
        headers: sameOriginHeaders(ownerCookie, true),
        body: JSON.stringify({ name: "Project Atlas" }),
      });
      expect(createDbRes.status).toBe(201);
      const dbMeta = (await createDbRes.json()) as { id: string; orgId: string; name: string };

      // Non-owner peer & guest are denied reading/writing roles and deleting the DB
      expect(
        (
          await SELF.fetch(`${APP_ORIGIN}/api/console/databases/${encodeURIComponent(dbMeta.id)}/roles`, {
            headers: sameOriginHeaders(peerCookie),
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await SELF.fetch(`${APP_ORIGIN}/api/console/databases/${encodeURIComponent(dbMeta.id)}/roles`, {
            method: "PUT",
            headers: sameOriginHeaders(guestCookie, true),
            body: JSON.stringify({ principalId: guestUserId, roles: ["editor"] }),
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await SELF.fetch(`${APP_ORIGIN}/api/console/databases/${encodeURIComponent(dbMeta.id)}`, {
            method: "DELETE",
            headers: sameOriginHeaders(peerCookie),
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await SELF.fetch(`${APP_ORIGIN}/api/console/databases/${encodeURIComponent(dbMeta.id)}`, {
            method: "DELETE",
            headers: sameOriginHeaders(guestCookie),
          })
        ).status,
      ).toBe(403);

      // Owner grants role to peer user and to design team using `team:<teamId>`
      const grantUserRes = await SELF.fetch(
        `${APP_ORIGIN}/api/console/databases/${encodeURIComponent(dbMeta.id)}/roles`,
        {
          method: "PUT",
          headers: sameOriginHeaders(ownerCookie, true),
          body: JSON.stringify({ principalId: peerUserId, roles: ["editor"] }),
        },
      );
      expect(grantUserRes.status).toBe(200);

      const grantTeamRes = await SELF.fetch(
        `${APP_ORIGIN}/api/console/databases/${encodeURIComponent(dbMeta.id)}/roles`,
        {
          method: "PUT",
          headers: sameOriginHeaders(ownerCookie, true),
          body: JSON.stringify({ principalId: `team:${designTeam.id}`, roles: ["viewer"] }),
        },
      );
      expect(grantTeamRes.status).toBe(200);

      // Owner inspects share state: grants have resolved member names/emails and team name/slug
      const shareStateRes = await SELF.fetch(
        `${APP_ORIGIN}/api/console/databases/${encodeURIComponent(dbMeta.id)}/roles`,
        { headers: sameOriginHeaders(ownerCookie) },
      );
      expect(shareStateRes.status).toBe(200);
      const shareState = (await shareStateRes.json()) as DatabaseShareState;
      expect(shareState.grants).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            principalId: ownerUserId,
            principalType: "user",
            displayName: "Owen Owner",
            secondaryLabel: "owen@share.test",
            roles: ["owner"],
          }),
          expect.objectContaining({
            principalId: peerUserId,
            principalType: "user",
            displayName: "Paula Peer",
            secondaryLabel: "paula@share.test",
            roles: ["editor"],
          }),
          expect.objectContaining({
            principalId: designTeam.id,
            principalType: "team",
            displayName: "Design",
            secondaryLabel: "@design",
            teamSlug: "design",
            roles: ["viewer"],
          }),
        ]),
      );

      // Last-owner safeguard: non-admin sole owner cannot revoke themselves
      const revokeSelfRes = await SELF.fetch(
        `${APP_ORIGIN}/api/console/databases/${encodeURIComponent(dbMeta.id)}/roles/${encodeURIComponent(ownerUserId)}`,
        { method: "DELETE", headers: sameOriginHeaders(ownerCookie) },
      );
      expect(revokeSelfRes.status).toBe(403);

      // Owner revokes team grant
      const revokeTeamRes = await SELF.fetch(
        `${APP_ORIGIN}/api/console/databases/${encodeURIComponent(dbMeta.id)}/roles/${encodeURIComponent(`team:${designTeam.id}`)}`,
        { method: "DELETE", headers: sameOriginHeaders(ownerCookie) },
      );
      expect(revokeTeamRes.status).toBe(200);
      const afterRevokeRes = await SELF.fetch(
        `${APP_ORIGIN}/api/console/databases/${encodeURIComponent(dbMeta.id)}/roles`,
        { headers: sameOriginHeaders(ownerCookie) },
      );
      const afterRevoke = (await afterRevokeRes.json()) as DatabaseShareState;
      expect(afterRevoke.grants.some((g) => g.principalId === designTeam.id)).toBe(false);

      // Owner deletes database cleanly via DELETE /api/console/databases/:id
      const deleteDbRes = await SELF.fetch(
        `${APP_ORIGIN}/api/console/databases/${encodeURIComponent(dbMeta.id)}`,
        { method: "DELETE", headers: sameOriginHeaders(ownerCookie) },
      );
      expect(deleteDbRes.status).toBe(200);
      expect(await deleteDbRes.json()).toEqual({ deleted: true, databaseId: dbMeta.id });

      const metaAfterDelete = await env.ORG_DO.getByName(doNames.org(dbMeta.orgId)).getDatabaseMeta(dbMeta.id);
      expect(metaAfterDelete).toBeNull();
    } finally {
      restore();
    }
  });

  it("supports Inspector cursor pagination past 100 records and server-side search with indexed vs scan explain", async () => {
    const t = await setup("inspector-pagination-search");

    // Declare an indexed field on `tickets` so we can verify both `indexed` and `scan` explain modes
    await applyTestRulesDo(t.dbStub, t.owner, {
      rules: "match /tickets/{id} { allow read, write: if true; }",
      indexedFields: [{ match: "tickets/{id}", fields: ["priority"] }],
    });

    // Seed 125 records via batch (in chunks of 50)
    for (let start = 0; start < 125; start += 50) {
      const ops = [];
      for (let i = start; i < Math.min(start + 50, 125); i++) {
        const padded = String(i + 1).padStart(3, "0");
        ops.push({
          op: "create" as const,
          collection: "tickets",
          id: `tkt_${padded}`,
          data: {
            title: i === 117 ? "Needle past page one" : `Regular ticket ${padded}`,
            priority: i === 117 ? "urgent" : "normal",
            note: i === 122 ? "unindexed-secret-code" : "standard",
          },
        });
      }
      await t.dbStub.batch(t.owner, ops);
    }

    // 1. Page 1 returns 100 records + non-null nextCursor + scan explain
    const page1 = await queryInspectorRecordsPage(t.owner, t.dbStub, "tickets");
    expect(page1.records).toHaveLength(100);
    expect(page1.truncated).toBe(true);
    expect(page1.nextCursor).toBeTruthy();
    expect(page1.explain).toMatchObject({ mode: "scan", rowsScanned: 125 });

    // 2. Page 2 using nextCursor returns remaining 25 records + null nextCursor with no overlap
    const page2 = await queryInspectorRecordsPage(t.owner, t.dbStub, "tickets", {
      cursor: page1.nextCursor,
    });
    expect(page2.records).toHaveLength(25);
    expect(page2.truncated).toBe(false);
    expect(page2.nextCursor).toBeNull();
    const allIds = new Set([...page1.records.map((r) => r.id), ...page2.records.map((r) => r.id)]);
    expect(allIds.size).toBe(125);

    // 3. Server-side free-text search finds unindexed field past record #100
    const unindexedSearch = await queryInspectorRecordsPage(t.owner, t.dbStub, "tickets", {
      search: "unindexed-secret-code",
    });
    expect(unindexedSearch.records.map((r) => r.id)).toEqual(["tkt_123"]);
    expect(unindexedSearch.explain).toMatchObject({ mode: "scan", rowsScanned: 125 });

    // 4. Server-side search finds record ID past record #100
    const idSearch = await queryInspectorRecordsPage(t.owner, t.dbStub, "tickets", {
      search: "tkt_118",
    });
    expect(idSearch.records.map((r) => r.id)).toEqual(["tkt_118"]);

    // 5. Structured equality search on indexed field reports explain.mode === "indexed"
    const indexedSearch = await queryInspectorRecordsPage(t.owner, t.dbStub, "tickets", {
      search: "priority==urgent",
    });
    expect(indexedSearch.records.map((r) => r.id)).toEqual(["tkt_118"]);
    expect(indexedSearch.explain?.mode).toBe("indexed");
    expect(indexedSearch.explain?.rowsScanned).toBe(1);

    // 6. Structured equality search on unindexed field reports explain.mode === "scan"
    const unindexedEq = await queryInspectorRecordsPage(t.owner, t.dbStub, "tickets", {
      search: "note==unindexed-secret-code",
    });
    expect(unindexedEq.records.map((r) => r.id)).toEqual(["tkt_123"]);
    expect(unindexedEq.explain?.mode).toBe("scan");

    // 7. Single-RPC free-text search supports cursor pagination across matches without overlap
    const searchPage1 = await queryInspectorRecordsPage(t.owner, t.dbStub, "tickets", {
      search: "Regular ticket",
      limit: 2,
    });
    expect(searchPage1.records).toHaveLength(2);
    expect(searchPage1.truncated).toBe(true);
    expect(searchPage1.nextCursor).toBeTruthy();

    const searchPage2 = await queryInspectorRecordsPage(t.owner, t.dbStub, "tickets", {
      search: "Regular ticket",
      limit: 2,
      cursor: searchPage1.nextCursor,
    });
    expect(searchPage2.records).toHaveLength(2);
    expect(
      new Set([...searchPage1.records.map((r) => r.id), ...searchPage2.records.map((r) => r.id)]).size,
    ).toBe(4);

    // 8. Strict limit validation rejects NaN, non-integers, and out-of-range limits
    for (const badLimit of [Number.NaN, 0, -1, 1.5, 101]) {
      await expect(
        queryInspectorRecordsPage(t.owner, t.dbStub, "tickets", { search: "Regular", limit: badLimit }),
      ).rejects.toMatchObject({ code: "INVALID_QUERY" });
    }
  });
});
