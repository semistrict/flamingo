import { SELF } from "cloudflare:test";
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
import { deriveUserId } from "../src/bouncer.ts";
import { isEligibleForOrgMemberRoles } from "../src/dos/database-roles.ts";
import { failure, setup } from "./code-setup.ts";
import { env } from "./env.ts";
import { APP_ORIGIN, BOUNCER_ISSUER, fakeBouncer } from "./fake-bouncer.ts";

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
    await db1Stub.rulesApply(ownerAuth, { rules: ROLE_GATED_RULES });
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
    await db2Stub.rulesApply(ownerAuth, { rules: ROLE_GATED_RULES });
    await db2Stub.createRecord(ownerAuth, "items", { title: "Seed 2" }, { id: "doc2" });
    expect(await db2Stub.getRecord(daveAuth, "items/doc2")).toBeTruthy();
    await db2Stub.updateRecord(carolAuth, "items/doc2", { title: "Carol on DB2" });

    // Unfiled DB3 has no inherited roles until moved into the folder
    const db3 = await orgStub.createDatabase({ name: "Moved DB", ownerId });
    const db3Stub = env.DATABASE_DO.getByName(doNames.database(orgId, db3.id));
    await db3Stub.rulesApply(ownerAuth, { rules: ROLE_GATED_RULES });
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
    await t.dbStub.rulesApply(t.owner, { rules: ROLE_GATED_RULES });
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
});
