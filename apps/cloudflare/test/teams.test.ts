import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { commandNamed, runCommand } from "@flamingo/commands";
import { doNames, TeamSchema } from "@flamingo/protocol";
import { DatabaseCapability, SiteDatabaseCapability } from "../src/rpc-gateway.ts";
import { currentSiteAuth, resolvePreviewAuth } from "../src/sites/viewer.ts";
import { mintSyncToken, readSyncToken } from "../src/sync/token.ts";
import { resolveAuthContext } from "../src/auth.ts";
import { env } from "./env.ts";
import { failure, setup } from "./code-setup.ts";

async function fixture(label: string) {
  const t = await setup(label);
  const { orgId } = t.owner;
  const userId = t.member.uid!;
  const org = env.ORG_DO.getByName(doNames.org(orgId));
  const member = env.MEMBER_DO.getByName(doNames.member(orgId, userId));
  const { apiKey } = await org.issueApiKey({ principalId: userId, principalType: "user", scopes: ["data:read"] });
  const auth = (databaseId?: string) => resolveAuthContext(env, { orgId, token: apiKey, databaseId });
  return { ...t, org, member, userId, auth };
}

describe("organization teams", () => {
  it("propagates membership and renames, merges grants by ID and revokes on deletion", async () => {
    const { owner, org, userId, member, auth, dbStub, databaseId, backend } = await fixture("teams");
    await env.MEMBER_DO.getByName(doNames.member(owner.orgId, owner.uid!)).upsertMember({
      orgId: owner.orgId, principalId: owner.uid!, principalType: "user", roles: ["admin"],
    });
    const manage = (input: unknown) => runCommand(commandNamed("teams_manage"), backend, owner, input);
    const team = TeamSchema.parse(await manage({ action: "create", slug: "engineering", name: "Engineering" }));
    const teamId = team.id;
    await manage({ action: "add_member", teamId, userId });
    expect((await member.getMemberContext())?.teams).toEqual([{ id: teamId, slug: "engineering", role: "member" }]);
    await manage({ action: "set_member_role", teamId, userId, role: "lead" });
    await dbStub.setPrincipalRoles(owner, userId, ["reader"]);
    await expect(runCommand(commandNamed("rules_manage"), backend, owner, {
      action: "set_roles", databaseId, principalId: "team:engineering", roles: ["reader", "editor"],
    })).resolves.toEqual({ principalId: teamId, roles: ["reader", "editor"] });
    expect(await org.getTeam(teamId)).toMatchObject({
      memberCount: 1, members: [{ userId, role: "lead" }], databases: [{ databaseId, roles: ["reader", "editor"] }],
    });
    const rules = `match /notes/{id} {
      allow get: if request.auth.token.flamingo.teams.hasAny(['engineering'])
        && 'engineering' in request.auth.token.flamingo.team_leads
        && 'editor' in request.auth.token.flamingo.roles;
    }`;
    await dbStub.rulesApply(owner, { rules });
    await dbStub.createRecord(owner, "notes", { text: "hello" }, { id: "one" });
    expect((await auth(databaseId)).dbRoles).toEqual(["reader", "editor"]);
    expect(await dbStub.getRecord(await auth(), "notes/one")).toMatchObject({ data: { text: "hello" } });
    await manage({ action: "update", teamId, slug: "platform" });
    const renamed = await auth(databaseId);
    expect(renamed.teams).toEqual([{ id: teamId, slug: "platform", role: "lead" }]);
    expect(renamed.dbRoles).toEqual(["reader", "editor"]);
    expect((await failure(dbStub.getRecord(renamed, "notes/one"))).code).toBe("RULE_DENIED");
    expect((await failure(org.resolveTeamSlug("engineering"))).code).toBe("NOT_FOUND");
    await manage({ action: "delete", teamId });
    expect((await auth(databaseId)).dbRoles).toEqual(["reader"]);
    expect((await member.getMemberContext())?.teams).toEqual([]);
    expect(await dbStub.getPrincipalRoles(teamId)).toEqual([]);
    expect((await org.createTeam({ name: "New", slug: "platform" })).id).not.toBe(teamId);
  });

  it("gates guests before permissive rules and recognizes direct and team grants", async () => {
    const { org, owner, userId, member, auth, dbStub, databaseId, backend } = await fixture("guest");
    await member.upsertMember({ orgId: owner.orgId, principalId: userId, principalType: "user", roles: ["guest"] });
    await dbStub.rulesApply(owner, { rules: "match /notes/{id} { allow read: if true; }" });
    await dbStub.createRecord(owner, "notes", {}, { id: "one" });
    const guest = await auth();
    expect(guest.isGuest).toBe(true);
    expect((await backend.orgOverview(guest)).databases).toEqual([]);
    await expect(runCommand(commandNamed("database_manage"), backend, { ...guest, scopes: ["*"] }, {
      action: "update", databaseId, name: "Forbidden",
    })).rejects.toMatchObject({ code: "FORBIDDEN_SCOPE" });
    expect((await failure(auth(databaseId))).code).toBe("FORBIDDEN_SCOPE");
    expect((await failure(dbStub.getRecord(guest, "notes/one"))).code).toBe("FORBIDDEN_SCOPE");
    await dbStub.setPrincipalRoles(owner, userId, ["reader"]);
    expect(await dbStub.getRecord(guest, "notes/one")).toBeTruthy();
    expect((await backend.orgOverview(guest)).databases.map((db) => db.id)).toEqual([databaseId]);
    await dbStub.setPrincipalRoles(owner, userId, []);
    const team = await org.createTeam({ slug: "vendor", name: "Vendor", external: true });
    await org.addTeamMember({ teamId: team.id, userId });
    expect((await failure(auth(databaseId))).code).toBe("FORBIDDEN_SCOPE");
    await dbStub.setPrincipalRoles(owner, team.id, ["reader"]);
    expect(await dbStub.getRecord(await auth(databaseId), "notes/one")).toBeTruthy();
    expect((await backend.orgOverview(await auth())).databases.map((db) => db.id)).toEqual([databaseId]);
    await org.removeTeamMember({ teamId: team.id, userId });
    expect((await backend.orgOverview(await auth())).databases).toEqual([]);
    expect((await failure(dbStub.getRecord(await auth(), "notes/one"))).code).toBe("FORBIDDEN_SCOPE");
    expect(await dbStub.rulesTest(owner, {
      method: "get", path: "notes/one",
      auth: { uid: userId, teams: ["vendor"], teamLeads: ["sales"], isGuest: true, dbRoles: ["reader"] },
      rules: `match /notes/{id} { allow get: if request.auth.token.flamingo.is_guest
        && 'vendor' in request.auth.token.flamingo.teams && 'sales' in request.auth.token.flamingo.team_leads; }`,
    })).toMatchObject({ allowed: true });
  });

  it("checks guest grants at sync issuance and consumption and stops inbox fan-out on revocation", async () => {
    const { owner, dbStub, member, userId, databaseId, auth } = await fixture("guest-sync");
    await member.upsertMember({ orgId: owner.orgId, principalId: userId, principalType: "user", roles: ["guest"] });
    const guest = await auth();
    const mint = () => mintSyncToken(env, guest, { databaseId, scope: "pages", mode: "readonly" });
    expect((await failure(mint())).code).toBe("FORBIDDEN_SCOPE");
    await dbStub.setPrincipalRoles(owner, userId, ["reader"]);
    const { token } = await mint();
    const verified = await readSyncToken(env, token);
    expect(verified?.auth).toMatchObject({ isGuest: true, member: { isGuest: true }, dbRoles: ["reader"] });
    // A scoped token must never turn a revocable role into a permanent explicit database grant.
    expect(verified?.auth.member?.dbGrants).not.toContain(databaseId);
    await dbStub.setPrincipalRoles(owner, userId, []);
    expect(await readSyncToken(env, token)).toBeNull();
    const inbox = () => member.queryInbox({ filter: "all" });
    const revoked = await inbox();
    expect(revoked.events[0]).toMatchObject({ kind: "role.set", href: `/databases/${databaseId}/internals` });
    await dbStub.createRecord(owner, "private", { title: "after" });
    expect((await inbox()).events).toEqual(revoked.events);
  });

  it("uses current team ownership for retained capabilities, previews and write sync during outbox retries", async () => {
    const { owner, org, userId, member, auth, dbStub, databaseId } = await fixture("team-revocation");
    const team = await org.createTeam({ name: "Support", slug: "support" });
    const target = { teamId: team.id, userId };
    await org.addTeamMember({ ...target, role: "lead" });
    await dbStub.setPrincipalRoles(owner, team.id, ["owner"]);
    await dbStub.rulesApply(owner, { rules: "match /notes/{id} { allow read: if false; }" });
    await dbStub.createRecord(owner, "notes", {}, { id: "one" });
    const caller = { ...await auth(databaseId), scopes: ["*"] };
    const site = new SiteDatabaseCapability(env, caller, databaseId);
    const db = new DatabaseCapability(env, caller, databaseId);
    const admin = await db.admin();
    const { token } = await mintSyncToken(env, caller, { databaseId, scope: "project", mode: "readwrite" });
    expect((await readSyncToken(env, token))?.auth.dbRoles).toContain("owner");
    expect(await site.get("notes/one")).toBeTruthy();
    const preview = await resolvePreviewAuth(env, caller, databaseId, { asRoles: ["member"] });
    expect((await currentSiteAuth(env, preview.auth, databaseId)).dbRoles).toEqual(["member"]);
    await runInDurableObject(member, (_instance, state) => {
      state.storage.sql.exec(`CREATE TRIGGER fail_sync BEFORE UPDATE OF teams_json ON _member_meta
        BEGIN SELECT RAISE(ABORT, 'temporary failure'); END`);
    });
    try {
      expect((await failure(org.setTeamMemberRole({ ...target, role: "member" }))).message).toContain("pending");
      expect((await auth()).teams?.[0]?.role).toBe("member");
      expect((await failure(org.removeTeamMember(target))).message).toContain("pending");
      expect((await auth(databaseId)).dbRoles).toEqual([]);
      expect((await failure(site.get("notes/one"))).code).toBe("RULE_DENIED");
      expect((await failure(db.get("notes/one"))).code).toBe("RULE_DENIED");
      expect((await failure(admin.rulesGet())).code).toBe("FORBIDDEN_SCOPE");
      expect((await failure(currentSiteAuth(env, preview.auth, databaseId))).code).toBe("FORBIDDEN_SCOPE");
      expect(await readSyncToken(env, token)).toBeNull();
    } finally {
      await runInDurableObject(member, (_instance, state) => state.storage.sql.exec("DROP TRIGGER fail_sync").toArray());
    }
    expect(await runDurableObjectAlarm(org)).toBe(true);
    expect((await member.getMemberContext())?.teams).toEqual([]);
  });

  it("retries a failed sync and ignores older deliveries", async () => {
    const { org, userId, member } = await fixture("retry");
    const team = await org.createTeam({ name: "Support", slug: "support" });
    await runInDurableObject(member, (_instance, state) => {
      state.storage.sql.exec(`CREATE TRIGGER fail_sync BEFORE UPDATE OF teams_json ON _member_meta
        BEGIN SELECT RAISE(ABORT, 'temporary failure'); END`);
    });
    await org.addTeamMember({ teamId: team.id, userId });
    await runInDurableObject(member, (_instance, state) => {
      state.storage.sql.exec("DROP TRIGGER fail_sync");
    });
    expect(await runDurableObjectAlarm(org)).toBe(true);
    await member.syncTeams([], 0);
    expect((await member.getMemberContext())?.teams).toEqual([{ id: team.id, slug: "support", role: "member" }]);
  });
});
