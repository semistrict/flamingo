import { runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  createId,
  doNames,
  ORG_MEMBERS_PRINCIPAL_ID,
  type AuditLogQueryResponse,
  type AuthContext,
  type DatabaseFolder,
  type OrgOverview,
} from "@flamingo/protocol";
import type {
  DatabaseShareState,
  FolderShareState,
} from "../src/api/console-databases-api.ts";
import { databaseRoles } from "../src/auth/guards.ts";
import { deriveUserId } from "../src/bouncer.ts";
import { isEligibleForOrgMemberRoles } from "../src/dos/database-roles.ts";
import { failure, setup } from "./code-setup.ts";
import { env } from "./env.ts";
import { APP_ORIGIN, BOUNCER_ISSUER, fakeBouncer } from "./fake-bouncer.ts";
import { applyTestRulesDo } from "./git-site-helper.ts";

function sameOriginHeaders(cookie: string, withJson = false): Record<string, string> {
  return {
    Cookie: cookie,
    Origin: APP_ORIGIN,
    ...(withJson ? { "Content-Type": "application/json" } : {}),
  };
}

const ROLE_GATED_RULES = `
function hasRole(r) {
  return request.auth != null && request.auth.token.flamingo.roles.hasAny([r]);
}
match /items/{docId} {
  allow read: if hasRole('viewer') || hasRole('editor') || hasRole('owner');
  allow write: if hasRole('editor') || hasRole('owner');
}
`;

describe("Wave 29A — Graded Permissions, Folder-Level Sharing & Org Default Database Access", () => {
  it("propagates folder grants (usr_*, tm_*, team:<slug>, *) to existing, newly created, and moved DBs and clears on unfiling/deletion", async () => {
    const orgId = createId("org");
    const ownerId = createId("user");
    const bobId = createId("user");
    const carolId = createId("user");
    const daveId = createId("user");

    const orgStub = env.ORG_DO.getByName(doNames.org(orgId));
    await orgStub.initOrg({ orgId, name: "Folder Access Org", opsLimit: 100_000 });

    for (const uid of [ownerId, bobId, carolId, daveId]) {
      await env.MEMBER_DO.getByName(doNames.member(orgId, uid)).upsertMember({
        orgId,
        principalId: uid,
        principalType: "user",
        roles: uid === ownerId ? ["admin"] : ["member"],
        dbGrants: ["*"],
      });
    }

    const team = await orgStub.createTeam({ name: "Engineering", slug: "eng" });
    await orgStub.addTeamMember({ teamId: team.id, userId: carolId, role: "member" });

    const authFor = (uid: string, teams: Array<{ id: string; slug: string; name: string; role: "member" | "lead" }> = []): AuthContext => ({
      orgId,
      principalType: "user",
      uid,
      issuer: null,
      member: {
        id: `mem_${orgId}:${uid}`,
        roles: uid === ownerId ? ["admin"] : ["member"],
        dbGrants: ["*"],
        teams,
      },
      teams,
      dbRoles: [],
      agent: null,
      session: null,
      claims: {},
      scopes: ["*"],
    });

    const ownerAuth = authFor(ownerId);
    const bobAuth = authFor(bobId);
    const carolAuth = authFor(carolId, [{ id: team.id, slug: team.slug, name: team.name, role: "member" }]);
    const daveAuth = authFor(daveId);

    const folder = await orgStub.createFolder({ name: "Engineering Docs" });
    expect(folder.roleCount).toBe(0);

    // Create DB1 inside the folder before setting folder roles
    const db1 = await orgStub.createDatabase({
      name: "Existing DB",
      ownerId,
      folderId: folder.id,
    });
    const db1Stub = env.DATABASE_DO.getByName(doNames.database(orgId, db1.id));
    await applyTestRulesDo(db1Stub, ownerAuth, { rules: ROLE_GATED_RULES });
    await db1Stub.createRecord(ownerAuth, "items", { title: "Seed" }, { id: "doc1" });

    // Before folder grants: bob, carol, dave cannot read
    expect((await failure(db1Stub.getRecord(bobAuth, "items/doc1"))).code).toBe("RULE_DENIED");
    expect((await failure(db1Stub.getRecord(carolAuth, "items/doc1"))).code).toBe("RULE_DENIED");
    expect((await failure(db1Stub.getRecord(daveAuth, "items/doc1"))).code).toBe("RULE_DENIED");

    // Reject retired role on folder
    expect(
      (await failure(orgStub.setFolderRole({ folderId: folder.id, principalId: bobId, roles: ["developer"] }))).code,
    ).toBe("INVALID_QUERY");

    // Grant usr_* (editor), team:<slug> (editor), and * (viewer) on the folder
    await orgStub.setFolderRole({ folderId: folder.id, principalId: bobId, roles: ["editor"] });
    await orgStub.setFolderRole({ folderId: folder.id, principalId: `team:${team.slug}`, roles: ["editor"] });
    await orgStub.setFolderRole({
      folderId: folder.id,
      principalId: ORG_MEMBERS_PRINCIPAL_ID,
      roles: ["viewer"],
    });

    // Verify folder roleCount in listFolders & getOverview (single GROUP BY, zero N+1)
    const folders = await orgStub.listFolders();
    expect(folders.find((f) => f.id === folder.id)?.roleCount).toBe(3);
    const overview = (await orgStub.getOverview(ownerAuth)) as unknown as OrgOverview;
    expect(overview.folders.find((f) => f.id === folder.id)?.roleCount).toBe(3);

    // Existing DB1 immediately has all 3 inherited grants
    const db1Inherited = await db1Stub.listInheritedRoles(ownerAuth);
    expect(db1Inherited).toHaveLength(3);
    expect(db1Inherited.every((g) => g.source === "folder" && g.folderName === "Engineering Docs")).toBe(true);

    // Bob (user editor) and Carol (team editor) can read & write; Dave (org member via *) can read but NOT write
    expect(await db1Stub.getRecord(bobAuth, "items/doc1")).toBeTruthy();
    await db1Stub.updateRecord(bobAuth, "items/doc1", { title: "Bob edit" });
    await db1Stub.updateRecord(carolAuth, "items/doc1", { title: "Carol edit" });
    expect(await db1Stub.getRecord(daveAuth, "items/doc1")).toBeTruthy();
    expect((await failure(db1Stub.updateRecord(daveAuth, "items/doc1", { title: "Dave nope" }))).code).toBe(
      "RULE_DENIED",
    );

    // Newly created DB2 inside the folder automatically inherits folder roles!
    const db2 = await orgStub.createDatabase({
      name: "New Folder DB",
      ownerId,
      folderId: folder.id,
    });
    const db2Stub = env.DATABASE_DO.getByName(doNames.database(orgId, db2.id));
    await applyTestRulesDo(db2Stub, ownerAuth, { rules: ROLE_GATED_RULES });
    await db2Stub.createRecord(ownerAuth, "items", { title: "Seed 2" }, { id: "doc2" });
    expect(await db2Stub.getRecord(daveAuth, "items/doc2")).toBeTruthy();
    await db2Stub.updateRecord(carolAuth, "items/doc2", { title: "Carol on DB2" });

    // Unfiled DB3 has no inherited roles until moved into the folder
    const db3 = await orgStub.createDatabase({ name: "Moved DB", ownerId });
    const db3Stub = env.DATABASE_DO.getByName(doNames.database(orgId, db3.id));
    await applyTestRulesDo(db3Stub, ownerAuth, { rules: ROLE_GATED_RULES });
    await db3Stub.createRecord(ownerAuth, "items", { title: "Seed 3" }, { id: "doc3" });
    expect((await failure(db3Stub.getRecord(bobAuth, "items/doc3"))).code).toBe("RULE_DENIED");

    // Move DB3 into folder -> inherits roles immediately
    await orgStub.moveDatabase({ databaseId: db3.id, folderId: folder.id });
    expect(await db3Stub.getRecord(bobAuth, "items/doc3")).toBeTruthy();
    await db3Stub.updateRecord(bobAuth, "items/doc3", { title: "Bob on moved DB" });

    // Rename folder -> updates folderName on inherited roles
    await orgStub.renameFolder({ folderId: folder.id, name: "Platform Docs" });
    const renamedInherited = await db3Stub.listInheritedRoles(ownerAuth);
    expect(renamedInherited.every((g) => g.folderName === "Platform Docs")).toBe(true);

    // Move DB3 back out to Unfiled -> clears folder grants
    await orgStub.moveDatabase({ databaseId: db3.id, folderId: null });
    expect(await db3Stub.listInheritedRoles(ownerAuth)).toEqual([]);
    expect((await failure(db3Stub.getRecord(bobAuth, "items/doc3"))).code).toBe("RULE_DENIED");

    // Delete folder -> unfiles DB1 & DB2 and clears their inherited folder roles
    await orgStub.deleteFolder({ folderId: folder.id });
    expect(await db1Stub.listInheritedRoles(ownerAuth)).toEqual([]);
    expect(await db2Stub.listInheritedRoles(ownerAuth)).toEqual([]);
    expect((await failure(db1Stub.getRecord(bobAuth, "items/doc1"))).code).toBe("RULE_DENIED");
    expect((await failure(db2Stub.getRecord(daveAuth, "items/doc2"))).code).toBe("RULE_DENIED");

    // Audit log captured folder.role.set
    const audit = (await orgStub.queryAuditLog({ action: "folder.role.set" })) as unknown as AuditLogQueryResponse;
    expect(audit.entries.length).toBeGreaterThanOrEqual(3);
  }, 30_000);

  it("grants '*' all-org-members roles only to real non-guest org members, NEVER guests, anonymous, or temporary accounts", async () => {
    const t = await setup("wildcard-security");
    const orgId = t.owner.orgId;
    await applyTestRulesDo(t.dbStub, t.owner, { rules: ROLE_GATED_RULES });
    await t.dbStub.createRecord(t.owner, "items", { title: "Internal" }, { id: "secret1" });

    // Direct '*' grant of 'editor'
    await t.dbStub.setPrincipalRoles(t.owner, ORG_MEMBERS_PRINCIPAL_ID, ["editor"]);

    // 1. Real non-guest org member inherits 'editor' -> can read & write
    expect(await t.dbStub.getRecord(t.member, "items/secret1")).toBeTruthy();
    await t.dbStub.updateRecord(t.member, "items/secret1", { title: "Member updated" });

    // 2. Non-guest org agent inherits 'editor'
    const agentAuth: AuthContext = {
      orgId,
      principalType: "agent",
      uid: createId("agent"),
      issuer: null,
      member: { id: `mem_${orgId}:agt`, roles: ["member"], dbGrants: ["*"] },
      dbRoles: [],
      agent: { id: "agt_1", kind: "runtime", scopes: ["*"] },
      session: null,
      claims: {},
      scopes: ["*"],
    };
    expect(await t.dbStub.getRecord(agentAuth, "items/secret1")).toBeTruthy();

    // 3. Guest via isGuest: true (even with dbGrants including this DB) MUST NOT inherit '*'
    const guestId = createId("user");
    const guestAuth1: AuthContext = {
      orgId,
      principalType: "user",
      uid: guestId,
      issuer: null,
      isGuest: true,
      member: { id: `mem_${orgId}:${guestId}`, roles: ["guest"], dbGrants: [t.databaseId], isGuest: true },
      dbRoles: [],
      agent: null,
      session: null,
      claims: {},
      scopes: ["data:read", "data:write"],
    };
    expect((await failure(t.dbStub.getRecord(guestAuth1, "items/secret1"))).code).toBe("RULE_DENIED");

    // 4. Guest via member.roles.includes("guest") without isGuest flag MUST NOT inherit '*'
    const guestAuth2: AuthContext = {
      orgId,
      principalType: "user",
      uid: guestId,
      issuer: null,
      member: { id: `mem_${orgId}:${guestId}`, roles: ["guest"], dbGrants: [t.databaseId] },
      dbRoles: [],
      agent: null,
      session: null,
      claims: {},
      scopes: ["data:read", "data:write"],
    };
    expect((await failure(t.dbStub.getRecord(guestAuth2, "items/secret1"))).code).toBe("RULE_DENIED");

    // 5. Temporary account MUST NOT inherit '*'
    const tempAuth: AuthContext = {
      ...t.member,
      temporary: true,
    };
    expect((await failure(t.dbStub.getRecord(tempAuth, "items/secret1"))).code).toBe("RULE_DENIED");

    // 6. Anonymous / shared-view visitor (member: null) MUST NOT inherit '*'
    const anonAuth: AuthContext = {
      orgId,
      principalType: "user",
      uid: "usr_anon_visitor",
      issuer: null,
      member: null,
      dbRoles: [],
      agent: null,
      session: null,
      claims: {},
      scopes: ["data:read"],
    };
    expect(isEligibleForOrgMemberRoles(anonAuth)).toBe(false);
    expect(isEligibleForOrgMemberRoles(guestAuth1)).toBe(false);
    expect(isEligibleForOrgMemberRoles(guestAuth2)).toBe(false);
    expect(isEligibleForOrgMemberRoles(tempAuth)).toBe(false);
    expect(isEligibleForOrgMemberRoles(t.member)).toBe(true);
    expect(isEligibleForOrgMemberRoles(agentAuth)).toBe(true);
    expect((await failure(t.dbStub.getRecord(anonAuth, "items/secret1"))).code).toBe("UNAUTHENTICATED");

    // 7. Wildcard '*' owner grant does NOT satisfy the last-concrete-owner safeguard
    await t.dbStub.setPrincipalRoles(t.owner, ORG_MEMBERS_PRINCIPAL_ID, ["owner"]);
    expect((await failure(t.dbStub.setPrincipalRoles(t.owner, t.owner.uid!, ["editor"]))).code).toBe(
      "FORBIDDEN_SCOPE",
    );
  }, 30_000);

  it("manages org default database access (none -> viewer -> editor -> none) and enforces admin-only mutations via Console REST API", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const bouncerOrgId = "org_wave29a_default_access";
      const adminSub = "sub_w29a_da_admin";
      const memberSub = "sub_w29a_da_member";
      const guestSub = "sub_w29a_da_guest";

      const adminCookie = await fakeBouncer.signIn({
        id_token: fakeBouncer.signIdToken({
          sub: adminSub,
          name: "Ada Admin",
          org_id: bouncerOrgId,
          org_name: "Wave29A Org",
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
          org_name: "Wave29A Org",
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
          org_name: "Wave29A Org",
          role: "guest",
          roles: ["guest"],
          permissions: [],
        }),
      });

      fakeBouncer.onApi("GET", `/api/v1/orgs/${bouncerOrgId}/members`, () =>
        Response.json({
          object: "list",
          data: [
            { id: "mem_1", user_sub: adminSub, status: "active", role: { slug: "admin" }, roles: [{ slug: "admin" }], created_at: 1 },
            { id: "mem_2", user_sub: memberSub, status: "active", role: { slug: "member" }, roles: [{ slug: "member" }], created_at: 2 },
          ],
        }),
      );

      const dbRes = await SELF.fetch(`${APP_ORIGIN}/api/console/databases`, {
        method: "POST",
        headers: sameOriginHeaders(adminCookie, true),
        body: JSON.stringify({ name: "Default Access DB" }),
      });
      expect(dbRes.status).toBe(201);
      const createdDb = (await dbRes.json()) as { id: string; orgId: string };
      const orgStub = env.ORG_DO.getByName(doNames.org(createdDb.orgId));

      // Default DB access starts as 'none'
      const getDefaultRes = await SELF.fetch(`${APP_ORIGIN}/api/console/org/default-access`, {
        headers: sameOriginHeaders(memberCookie),
      });
      expect(getDefaultRes.status).toBe(200);
      expect(await getDefaultRes.json()).toEqual({ defaultDbAccess: "none" });

      // Non-admin member & guest get 403
      const [memberPutDefault, guestGetDefault] = await Promise.all([
        SELF.fetch(`${APP_ORIGIN}/api/console/org/default-access`, {
          method: "PUT",
          headers: sameOriginHeaders(memberCookie, true),
          body: JSON.stringify({ defaultDbAccess: "viewer" }),
        }),
        SELF.fetch(`${APP_ORIGIN}/api/console/org/default-access`, {
          headers: sameOriginHeaders(guestCookie),
        }),
      ]);
      expect(memberPutDefault.status).toBe(403);
      expect(guestGetDefault.status).toBe(403);

      // Admin cycles none -> viewer -> editor -> none and verifies OrgOverview + DB propagation
      for (const level of ["viewer", "editor", "none"] as const) {
        const putRes = await SELF.fetch(`${APP_ORIGIN}/api/console/org/default-access`, {
          method: "PUT",
          headers: sameOriginHeaders(adminCookie, true),
          body: JSON.stringify({ defaultDbAccess: level }),
        });
        expect(putRes.status).toBe(200);
        expect(putRes.headers.get("Cache-Control")).toBe("no-store");
        expect(await putRes.json()).toEqual({ defaultDbAccess: level });

        const [overviewRaw, rolesRes] = await Promise.all([
          orgStub.getInternalOverview(),
          SELF.fetch(
            `${APP_ORIGIN}/api/console/databases/${encodeURIComponent(createdDb.id)}/roles`,
            { headers: sameOriginHeaders(adminCookie) },
          ),
        ]);
        const overview = overviewRaw as unknown as OrgOverview;
        expect(overview.defaultDbAccess).toBe(level);
        expect(rolesRes.status).toBe(200);
        const shareState = (await rolesRes.json()) as DatabaseShareState;
        expect(shareState.defaultDbAccess).toBe(level);
        const orgDefaultGrant = shareState.inheritedGrants?.find((g) => g.source === "org_default");
        if (level === "none") {
          expect(orgDefaultGrant).toBeUndefined();
        } else {
          expect(orgDefaultGrant).toMatchObject({
            principalId: "*",
            principalType: "org_members",
            displayName: "All org members",
            roles: [level],
            source: "org_default",
          });
        }
      }
    } finally {
      restore();
    }
  }, 30_000);

  it("manages folder roles, '*' DB grants, and audit log since/until filters via Console REST API", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const bouncerOrgId = "org_wave29a_folders_audit";
      const adminSub = "sub_w29a_fa_admin";
      const memberSub = "sub_w29a_fa_member";

      const adminCookie = await fakeBouncer.signIn({
        id_token: fakeBouncer.signIdToken({
          sub: adminSub,
          name: "Ada Admin",
          org_id: bouncerOrgId,
          org_name: "Wave29A Org",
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
          org_name: "Wave29A Org",
          role: "member",
          roles: ["member"],
          permissions: ["db:manage"],
        }),
      });
      const [adminUserId, memberUserId] = await Promise.all([
        deriveUserId(BOUNCER_ISSUER, adminSub),
        deriveUserId(BOUNCER_ISSUER, memberSub),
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

      // Provision folder & database via Console API
      const folderRes = await SELF.fetch(`${APP_ORIGIN}/api/console/folders`, {
        method: "POST",
        headers: sameOriginHeaders(adminCookie, true),
        body: JSON.stringify({ name: "Shared Workspace" }),
      });
      expect(folderRes.status).toBe(201);
      const folder = (await folderRes.json()) as DatabaseFolder;

      const dbRes = await SELF.fetch(`${APP_ORIGIN}/api/console/databases`, {
        method: "POST",
        headers: sameOriginHeaders(adminCookie, true),
        body: JSON.stringify({ name: "Shared DB", folderId: folder.id }),
      });
      expect(dbRes.status).toBe(201);
      const createdDb = (await dbRes.json()) as { id: string };

      // Non-admin can GET folder roles (canManage: false) but gets 403 on PUT
      const [memberFolderGet, memberFolderPut] = await Promise.all([
        SELF.fetch(
          `${APP_ORIGIN}/api/console/folders/${encodeURIComponent(folder.id)}/roles`,
          { headers: sameOriginHeaders(memberCookie) },
        ),
        SELF.fetch(
          `${APP_ORIGIN}/api/console/folders/${encodeURIComponent(folder.id)}/roles`,
          {
            method: "PUT",
            headers: sameOriginHeaders(memberCookie, true),
            body: JSON.stringify({ principalId: memberUserId, roles: ["editor"] }),
          },
        ),
      ]);
      expect(memberFolderGet.status).toBe(200);
      expect(((await memberFolderGet.json()) as FolderShareState).canManage).toBe(false);
      expect(memberFolderPut.status).toBe(403);

      // Admin sets folder role for member + '*', and direct '*' viewer on the DB
      const [adminFolderPut, adminFolderWildcard, dbWildcardPut] = await Promise.all([
        SELF.fetch(
          `${APP_ORIGIN}/api/console/folders/${encodeURIComponent(folder.id)}/roles`,
          {
            method: "PUT",
            headers: sameOriginHeaders(adminCookie, true),
            body: JSON.stringify({ principalId: memberUserId, roles: ["editor"] }),
          },
        ),
        SELF.fetch(
          `${APP_ORIGIN}/api/console/folders/${encodeURIComponent(folder.id)}/roles`,
          {
            method: "PUT",
            headers: sameOriginHeaders(adminCookie, true),
            body: JSON.stringify({ principalId: ORG_MEMBERS_PRINCIPAL_ID, roles: ["viewer"] }),
          },
        ),
        SELF.fetch(
          `${APP_ORIGIN}/api/console/databases/${encodeURIComponent(createdDb.id)}/roles`,
          {
            method: "PUT",
            headers: sameOriginHeaders(adminCookie, true),
            body: JSON.stringify({ principalId: ORG_MEMBERS_PRINCIPAL_ID, roles: ["viewer"] }),
          },
        ),
      ]);
      expect(adminFolderPut.status).toBe(200);
      expect(adminFolderWildcard.status).toBe(200);
      expect(dbWildcardPut.status).toBe(200);
      const dbWildcardBody = (await dbWildcardPut.json()) as {
        grant: { principalId: string; principalType: string; displayName: string; roles: string[] };
      };
      expect(dbWildcardBody.grant).toMatchObject({
        principalId: "*",
        principalType: "org_members",
        displayName: "All org members",
        roles: ["viewer"],
      });

      const dbRolesGet = await SELF.fetch(
        `${APP_ORIGIN}/api/console/databases/${encodeURIComponent(createdDb.id)}/roles`,
        { headers: sameOriginHeaders(adminCookie) },
      );
      expect(dbRolesGet.status).toBe(200);
      const dbShareState = (await dbRolesGet.json()) as DatabaseShareState;
      expect(dbShareState.grants.some((g) => g.principalId === "*" && g.principalType === "org_members")).toBe(
        true,
      );
      expect(
        dbShareState.inheritedGrants?.some(
          (g) => g.source === "folder" && g.folderName === "Shared Workspace" && g.principalId === memberUserId,
        ),
      ).toBe(true);

      // Delete direct '*' grant on DB and folder '*' grant
      const [dbWildcardDel, folderWildcardDel] = await Promise.all([
        SELF.fetch(
          `${APP_ORIGIN}/api/console/databases/${encodeURIComponent(createdDb.id)}/roles/${encodeURIComponent("*")}`,
          { method: "DELETE", headers: sameOriginHeaders(adminCookie) },
        ),
        SELF.fetch(
          `${APP_ORIGIN}/api/console/folders/${encodeURIComponent(folder.id)}/roles/${encodeURIComponent("*")}`,
          { method: "DELETE", headers: sameOriginHeaders(adminCookie) },
        ),
      ]);
      expect(dbWildcardDel.status).toBe(200);
      expect(folderWildcardDel.status).toBe(200);

      // Audit log endpoints forward `since` and `until` cleanly
      const futureIso = new Date(Date.now() + 60_000).toISOString();
      const pastIso = new Date(Date.now() - 60_000).toISOString();

      const [orgAuditAll, orgAuditEmpty, dbAuditAll, dbAuditEmpty] = await Promise.all([
        SELF.fetch(
          `${APP_ORIGIN}/api/console/audit-log?since=${encodeURIComponent(pastIso)}&until=${encodeURIComponent(futureIso)}`,
          { headers: sameOriginHeaders(adminCookie) },
        ),
        SELF.fetch(
          `${APP_ORIGIN}/api/console/audit-log?since=${encodeURIComponent(futureIso)}`,
          { headers: sameOriginHeaders(adminCookie) },
        ),
        SELF.fetch(
          `${APP_ORIGIN}/api/console/databases/${encodeURIComponent(createdDb.id)}/audit-log?since=${encodeURIComponent(pastIso)}&until=${encodeURIComponent(futureIso)}`,
          { headers: sameOriginHeaders(adminCookie) },
        ),
        SELF.fetch(
          `${APP_ORIGIN}/api/console/databases/${encodeURIComponent(createdDb.id)}/audit-log?until=${encodeURIComponent(pastIso)}`,
          { headers: sameOriginHeaders(adminCookie) },
        ),
      ]);
      expect(orgAuditAll.status).toBe(200);
      expect(((await orgAuditAll.json()) as AuditLogQueryResponse).entries.some((e) => e.action === "folder.role.set")).toBe(true);
      expect(orgAuditEmpty.status).toBe(200);
      expect(((await orgAuditEmpty.json()) as AuditLogQueryResponse).entries).toHaveLength(0);
      expect(dbAuditAll.status).toBe(200);
      expect(
        ((await dbAuditAll.json()) as AuditLogQueryResponse).entries.some(
          (e) => e.action === "role.set" && e.actor.id === adminUserId,
        ),
      ).toBe(true);
      expect(dbAuditEmpty.status).toBe(200);
      expect(((await dbAuditEmpty.json()) as AuditLogQueryResponse).entries).toHaveLength(0);
    } finally {
      restore();
    }
  }, 30_000);

  it("ignores stale inherited-role generations, drains durable OrgDO outbox via alarm, and pulls fresh roles on PITR checkpoint restore (H1 + M6)", async () => {
    const orgId = createId("org");
    const ownerId = createId("user");
    const bobId = createId("user");
    const carolId = createId("user");

    const orgStub = env.ORG_DO.getByName(doNames.org(orgId));
    await orgStub.initOrg({ orgId, name: "Outbox & PITR Org", opsLimit: 100_000 });

    const authFor = (uid: string, roles: string[] = ["member"]): AuthContext => ({
      orgId,
      principalType: "user",
      uid,
      issuer: null,
      member: { id: `mem_${orgId}:${uid}`, roles, dbGrants: ["*"] },
      dbRoles: [],
      agent: null,
      session: null,
      claims: {},
      scopes: ["*"],
    });

    const ownerAuth = authFor(ownerId, ["admin"]);
    const bobAuth = authFor(bobId);
    const carolAuth = authFor(carolId);

    const folder = await orgStub.createFolder({ name: "Protected Folder" });
    const db = await orgStub.createDatabase({
      name: "Gen DB",
      ownerId,
      folderId: folder.id,
    });
    const dbStub = env.DATABASE_DO.getByName(doNames.database(orgId, db.id));
    await applyTestRulesDo(dbStub, ownerAuth, { rules: ROLE_GATED_RULES });
    await dbStub.createRecord(ownerAuth, "items", { title: "v1" }, { id: "doc1" });

    // 1. Grant bob editor on folder -> generation bumps & syncs
    await orgStub.setFolderRole({ folderId: folder.id, principalId: bobId, roles: ["editor"] });
    const snapAfterGrant = await orgStub.getInheritedRolesForDatabase(db.id);
    expect(snapAfterGrant.generation).toBeGreaterThanOrEqual(1);
    expect(snapAfterGrant.grants.some((g) => g.principalId === bobId)).toBe(true);
    expect(await dbStub.getRecord(bobAuth, "items/doc1")).toBeTruthy();

    // Save a checkpoint while bob STILL holds the folder editor grant
    const checkpoint = await dbStub.createCheckpoint(ownerAuth, "while-bob-had-access");

    // 2. Revoke bob and grant carol viewer -> generation advances
    await orgStub.setFolderRole({ folderId: folder.id, principalId: bobId, roles: [] });
    await orgStub.setFolderRole({ folderId: folder.id, principalId: carolId, roles: ["viewer"] });
    const snapAfterRevoke = await orgStub.getInheritedRolesForDatabase(db.id);
    expect(snapAfterRevoke.generation).toBeGreaterThan(snapAfterGrant.generation);
    expect(snapAfterRevoke.grants.some((g) => g.principalId === bobId)).toBe(false);
    expect(snapAfterRevoke.grants.some((g) => g.principalId === carolId)).toBe(true);
    expect((await failure(dbStub.getRecord(bobAuth, "items/doc1"))).code).toBe("RULE_DENIED");
    expect(await dbStub.getRecord(carolAuth, "items/doc1")).toBeTruthy();

    // 3. Stale generation passed to syncInheritedRoles MUST be ignored (cannot resurrect bob)
    await dbStub.syncInheritedRoles(snapAfterGrant.grants, snapAfterGrant.generation);
    const inheritedAfterStale = await dbStub.listInheritedRoles(ownerAuth);
    expect(inheritedAfterStale.some((g) => g.principalId === bobId)).toBe(false);
    expect(inheritedAfterStale.some((g) => g.principalId === carolId)).toBe(true);
    expect((await failure(dbStub.getRecord(bobAuth, "items/doc1"))).code).toBe("RULE_DENIED");

    // 4. Outbox alarm drains pending inherited-role syncs cleanly
    await runInDurableObject(dbStub, (_instance, state) => {
      state.storage.sql.exec("DELETE FROM _db_inherited_roles");
      state.storage.sql.exec("DELETE FROM _meta WHERE k = 'inherited_access_gen'");
    });
    expect(await dbStub.listInheritedRoles(ownerAuth)).toEqual([]);

    await runInDurableObject(orgStub, (_instance, state) => {
      state.storage.sql.exec(
        "INSERT OR REPLACE INTO _inherited_role_sync_outbox (database_id, enqueued_at) VALUES (?, ?)",
        db.id,
        Date.now(),
      );
    });
    await runInDurableObject(orgStub, (instance) => instance.alarm());

    const remainingOutbox = await runInDurableObject(orgStub, (_instance, state) =>
      state.storage.sql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM _inherited_role_sync_outbox").toArray()[0]!.c,
    );
    expect(remainingOutbox).toBe(0);
    const inheritedAfterAlarm = await dbStub.listInheritedRoles(ownerAuth);
    expect(inheritedAfterAlarm.some((g) => g.principalId === carolId)).toBe(true);
    expect(inheritedAfterAlarm.some((g) => g.principalId === bobId)).toBe(false);

    // 5. PITR / checkpoint restore pulls fresh inherited roles from OrgDO and NEVER resurrects bob
    // Simulate a bookmark restore bringing back the old _db_inherited_roles row and old generation
    await runInDurableObject(dbStub, (_instance, state) => {
      state.storage.sql.exec("DELETE FROM _db_inherited_roles");
      state.storage.sql.exec(
        `INSERT INTO _db_inherited_roles (source, principal_id, roles_json, folder_id, folder_name, updated_at)
         VALUES ('folder', ?, '["editor"]', ?, 'Protected Folder', ?)`,
        bobId,
        folder.id,
        new Date().toISOString(),
      );
      state.storage.sql.exec(
        "INSERT OR REPLACE INTO _meta (k, v) VALUES ('inherited_access_gen', ?)",
        String(snapAfterGrant.generation),
      );
    });
    expect(await dbStub.getRecord(bobAuth, "items/doc1")).toBeTruthy();

    await dbStub.rollbackToCheckpoint(ownerAuth, checkpoint.checkpointId);
    const inheritedAfterRollback = await dbStub.listInheritedRoles(ownerAuth);
    expect(inheritedAfterRollback.some((g) => g.principalId === bobId)).toBe(false);
    expect(inheritedAfterRollback.some((g) => g.principalId === carolId)).toBe(true);
    expect((await failure(dbStub.getRecord(bobAuth, "items/doc1"))).code).toBe("RULE_DENIED");
    expect(await dbStub.getRecord(carolAuth, "items/doc1")).toBeTruthy();

    // Also verify recordRestoredRollback (platform PITR bookmark path) clears & pulls fresh grants
    await runInDurableObject(dbStub, (_instance, state) => {
      state.storage.sql.exec("DELETE FROM _db_inherited_roles");
      state.storage.sql.exec(
        `INSERT INTO _db_inherited_roles (source, principal_id, roles_json, folder_id, folder_name, updated_at)
         VALUES ('folder', ?, '["editor"]', ?, 'Protected Folder', ?)`,
        bobId,
        folder.id,
        new Date().toISOString(),
      );
      state.storage.sql.exec(
        "INSERT OR REPLACE INTO _meta (k, v) VALUES ('inherited_access_gen', '999999')",
      );
    });
    await dbStub.recordRestoredRollback(ownerAuth, {
      restored: true,
      checkpointId: checkpoint.checkpointId,
      bookmark: checkpoint.bookmark,
      label: checkpoint.label ?? null,
    });
    const inheritedAfterBookmarkRestore = await dbStub.listInheritedRoles(ownerAuth);
    expect(inheritedAfterBookmarkRestore.some((g) => g.principalId === bobId)).toBe(false);
    expect(inheritedAfterBookmarkRestore.some((g) => g.principalId === carolId)).toBe(true);
    expect((await failure(dbStub.getRecord(bobAuth, "items/doc1"))).code).toBe("RULE_DENIED");
  }, 30_000);

  it("keeps Worker-side databaseRoles() aligned with DatabaseDO on '*', folder, and org-default roles (M3)", async () => {
    const orgId = createId("org");
    const ownerId = createId("user");
    const memberId = createId("user");
    const guestId = createId("user");

    const orgStub = env.ORG_DO.getByName(doNames.org(orgId));
    await orgStub.initOrg({ orgId, name: "M3 Parity Org", opsLimit: 100_000 });
    const folder = await orgStub.createFolder({ name: "Shared" });
    const db = await orgStub.createDatabase({ name: "Parity DB", ownerId, folderId: folder.id });
    const dbStub = env.DATABASE_DO.getByName(doNames.database(orgId, db.id));

    const ownerAuth: AuthContext = {
      orgId,
      principalType: "user",
      uid: ownerId,
      issuer: null,
      member: { id: `mem_${orgId}:${ownerId}`, roles: ["admin"], dbGrants: ["*"] },
      dbRoles: [],
      agent: null,
      session: null,
      claims: {},
      scopes: ["*"],
    };
    const memberAuth: AuthContext = {
      orgId,
      principalType: "user",
      uid: memberId,
      issuer: null,
      member: { id: `mem_${orgId}:${memberId}`, roles: ["member"], dbGrants: ["*"] },
      dbRoles: [],
      agent: null,
      session: null,
      claims: {},
      scopes: ["*"],
    };
    const tempAuth: AuthContext = {
      ...memberAuth,
      temporary: true,
    };
    const guestAuth: AuthContext = {
      orgId,
      principalType: "user",
      uid: guestId,
      issuer: null,
      isGuest: true,
      member: { id: `mem_${orgId}:${guestId}`, roles: ["guest"], dbGrants: [db.id], isGuest: true },
      dbRoles: [],
      agent: null,
      session: null,
      claims: {},
      scopes: ["data:read"],
    };

    // Org default = viewer, folder '*' = editor, direct '*' = reviewer
    await orgStub.setDefaultDbAccess("viewer");
    await orgStub.setFolderRole({
      folderId: folder.id,
      principalId: ORG_MEMBERS_PRINCIPAL_ID,
      roles: ["editor"],
    });
    await dbStub.setPrincipalRoles(ownerAuth, ORG_MEMBERS_PRINCIPAL_ID, ["reviewer"]);

    // Worker-side databaseRoles() returns all '*' roles for real org members
    const workerMemberRoles = await databaseRoles(env, memberAuth, db.id);
    expect([...workerMemberRoles].sort()).toEqual(["editor", "reviewer", "viewer"]);

    // Temporary account and guest MUST NOT receive any '*' roles from Worker-side databaseRoles()
    expect(await databaseRoles(env, tempAuth, db.id)).toEqual([]);
    expect(await databaseRoles(env, guestAuth, db.id)).toEqual([]);

    // Direct DatabaseDO.getPrincipalRoles defaults includeOrgMembers = false (fail-closed)
    expect(await dbStub.getPrincipalRoles(memberId)).toEqual([]);
    expect([...(await dbStub.getPrincipalRoles(memberId, [], true))].sort()).toEqual([
      "editor",
      "reviewer",
      "viewer",
    ]);
  }, 30_000);

  it("includes folder-granted databases in guest OrgOverview discovery and concrete folder users in stakeholders (M7)", async () => {
    const orgId = createId("org");
    const ownerId = createId("user");
    const guestDirectId = createId("user");
    const guestTeamId = createId("user");
    const guestOutsiderId = createId("user");

    const orgStub = env.ORG_DO.getByName(doNames.org(orgId));
    await orgStub.initOrg({ orgId, name: "Guest Folder Org", opsLimit: 100_000 });
    for (const uid of [ownerId, guestDirectId, guestTeamId, guestOutsiderId]) {
      await env.MEMBER_DO.getByName(doNames.member(orgId, uid)).upsertMember({
        orgId,
        principalId: uid,
        principalType: "user",
        roles: uid === ownerId ? ["admin"] : ["guest"],
        dbGrants: ["*"],
      });
    }

    const contractorTeam = await orgStub.createTeam({ name: "Contractors", slug: "contractors", external: true });
    await orgStub.addTeamMember({ teamId: contractorTeam.id, userId: guestTeamId, role: "member" });

    const sharedFolder = await orgStub.createFolder({ name: "Partner Folder" });
    const orgOnlyFolder = await orgStub.createFolder({ name: "Org Only Folder" });

    const partnerDb = await orgStub.createDatabase({
      name: "Partner DB",
      ownerId,
      folderId: sharedFolder.id,
    });
    const orgOnlyDb = await orgStub.createDatabase({
      name: "Internal DB",
      ownerId,
      folderId: orgOnlyFolder.id,
    });

    // Org-only folder grants '*' -> guests MUST NEVER discover Internal DB
    await orgStub.setFolderRole({
      folderId: orgOnlyFolder.id,
      principalId: ORG_MEMBERS_PRINCIPAL_ID,
      roles: ["editor"],
    });
    await orgStub.setDefaultDbAccess("viewer");

    // Partner folder grants direct guest user + external team
    await orgStub.setFolderRole({
      folderId: sharedFolder.id,
      principalId: guestDirectId,
      roles: ["viewer"],
    });
    await orgStub.setFolderRole({
      folderId: sharedFolder.id,
      principalId: contractorTeam.id,
      roles: ["editor"],
    });

    const guestCaller = (uid: string) => ({
      uid,
      isGuest: true,
      member: { id: `mem_${orgId}:${uid}`, roles: ["guest"], dbGrants: ["*"], isGuest: true },
    });

    // Direct folder guest discovers Partner DB + Partner Folder, NOT Internal DB
    const directOverview = (await orgStub.getOverview(guestCaller(guestDirectId))) as unknown as OrgOverview;
    expect(directOverview.databases.map((d) => d.id)).toEqual([partnerDb.id]);
    expect(directOverview.folders.map((f) => f.id)).toEqual([sharedFolder.id]);

    // Team folder guest discovers Partner DB + Partner Folder, NOT Internal DB
    const teamOverview = (await orgStub.getOverview(guestCaller(guestTeamId))) as unknown as OrgOverview;
    expect(teamOverview.databases.map((d) => d.id)).toEqual([partnerDb.id]);
    expect(teamOverview.folders.map((f) => f.id)).toEqual([sharedFolder.id]);

    // Outsider guest sees neither DB (never inherits '*' folder or org default)
    const outsiderOverview = (await orgStub.getOverview(guestCaller(guestOutsiderId))) as unknown as OrgOverview;
    expect(outsiderOverview.databases).toEqual([]);
    expect(outsiderOverview.folders).toEqual([]);

    // Stakeholder resolution includes concrete usr_* folder grant (guestDirectId), never '*' or tm_*
    const partnerDbStub = env.DATABASE_DO.getByName(doNames.database(orgId, partnerDb.id));
    const stakeholders = await runInDurableObject(partnerDbStub, (instance) => {
      // Access the underlying roles store's stakeholder resolution via DatabaseDO's internal stores
      const stores = (instance as unknown as { stores: { rolesStore: { listStakeholderUserIdsSync(): string[] } } }).stores;
      return stores.rolesStore.listStakeholderUserIdsSync();
    });
    expect(stakeholders).toContain(ownerId);
    expect(stakeholders).toContain(guestDirectId);
    expect(stakeholders).not.toContain(ORG_MEMBERS_PRINCIPAL_ID);
    expect(stakeholders).not.toContain(contractorTeam.id);

    // Org-only DB with '*' folder grant must NOT include '*' as stakeholder
    const orgOnlyDbStub = env.DATABASE_DO.getByName(doNames.database(orgId, orgOnlyDb.id));
    const orgOnlyStakeholders = await runInDurableObject(orgOnlyDbStub, (instance) => {
      const stores = (instance as unknown as { stores: { rolesStore: { listStakeholderUserIdsSync(): string[] } } }).stores;
      return stores.rolesStore.listStakeholderUserIdsSync();
    });
    expect(orgOnlyStakeholders).toEqual([ownerId]);
  }, 30_000);
});
