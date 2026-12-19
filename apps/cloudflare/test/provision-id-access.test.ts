import { describe, expect, it } from "vitest";
import { runInDurableObject } from "cloudflare:test";
import { createId, doNames, type AuthContext } from "@flamingo/protocol";
import { cloneDatabase } from "../src/copies.ts";
import { createDatabase } from "../src/templates.ts";
import { env } from "./env.ts";
import { failure } from "./code-setup.ts";

async function setupMultiUserOrg(label: string) {
  const orgId = createId("org");
  const adminId = createId("user");
  const userAId = createId("user");
  const userBId = createId("user");
  const orgStub = env.ORG_DO.getByName(doNames.org(orgId));
  await orgStub.initOrg({ orgId, name: `Org ${label}`, opsLimit: 100_000 });

  await env.MEMBER_DO.getByName(doNames.member(orgId, adminId)).upsertMember({
    orgId,
    principalId: adminId,
    principalType: "user",
    roles: ["admin"],
    dbGrants: ["*"],
  });
  await env.MEMBER_DO.getByName(doNames.member(orgId, userAId)).upsertMember({
    orgId,
    principalId: userAId,
    principalType: "user",
    roles: ["member"],
    dbGrants: ["*"],
  });
  // Non-admin org member with db:manage scope and NO grant on User A's private database.
  await env.MEMBER_DO.getByName(doNames.member(orgId, userBId)).upsertMember({
    orgId,
    principalId: userBId,
    principalType: "user",
    roles: ["member"],
    dbGrants: ["db_b_src"],
  });

  const folder = await orgStub.createFolder({ name: "Confidential Payroll", actor: null });

  const authFor = (uid: string, roles: string[], dbGrants: string[]): AuthContext => ({
    orgId,
    principalType: "user",
    uid,
    issuer: null,
    member: { id: `mem_${orgId}:${uid}`, roles, dbGrants },
    dbRoles: [],
    agent: null,
    session: null,
    claims: { name: uid },
    scopes: ["db:manage", "data:read", "data:write", "org:read"],
  });

  return {
    orgId,
    orgStub,
    folder,
    userA: authFor(userAId, ["member"], ["*"]),
    userB: authFor(userBId, ["member"], ["db_b_src"]),
  };
}

describe("provisionDatabase cross-user ID isolation (M2)", () => {
  it("refuses createDatabase, cloneDatabase, and template instantiation when another user owns the requested id", async () => {
    const { orgStub, folder, userA, userB } = await setupMultiUserOrg("m2-disclosure");

    const secretDb = await createDatabase(env, userA, {
      id: "db_secret_m2",
      name: "Payroll Private",
      folderId: folder.id,
    });
    expect(secretDb).toMatchObject({
      id: "db_secret_m2",
      name: "Payroll Private",
      ownerId: userA.uid,
      folderId: folder.id,
    });

    // Clear slug entry to confirm a non-owner probe causes no slug assignment side effect.
    await runInDurableObject(orgStub, (_instance, state) => {
      state.storage.sql.exec("DELETE FROM _database_slugs WHERE database_id = ?", "db_secret_m2");
    });
    expect(await orgStub.getDatabaseSlug("db_secret_m2")).toBeNull();

    // 1. User B probing createDatabase with User A's private database id must get VERSION_CONFLICT,
    //    never disclose User A's DatabaseMeta, and never mutate slug state.
    const createProbeErr = await failure(
      createDatabase(env, userB, { id: "db_secret_m2", name: "probe" }),
    );
    expect(createProbeErr.code).toBe("VERSION_CONFLICT");
    expect(createProbeErr.message).not.toContain("Payroll Private");
    expect(createProbeErr.message).not.toContain(userA.uid!);
    expect(JSON.stringify(createProbeErr.details)).not.toContain("Payroll Private");
    expect(JSON.stringify(createProbeErr.details)).not.toContain(userA.uid!);
    expect(await orgStub.getDatabaseSlug("db_secret_m2")).toBeNull();

    // 2. User B cloning their own database into User A's existing id must also get VERSION_CONFLICT.
    await createDatabase(env, userB, { id: "db_b_src", name: "User B Source" });
    const cloneProbeErr = await failure(
      cloneDatabase(env, userB, { databaseId: "db_b_src", id: "db_secret_m2", name: "probe" }),
    );
    expect(cloneProbeErr.code).toBe("VERSION_CONFLICT");
    expect(cloneProbeErr.message).not.toContain("Payroll Private");
    expect(cloneProbeErr.message).not.toContain(userA.uid!);

    // 3. User B instantiating a template into User A's existing id must also get VERSION_CONFLICT.
    const templateProbeErr = await failure(
      createDatabase(env, userB, { id: "db_secret_m2", template: "issue-tracker", name: "probe" }),
    );
    expect(templateProbeErr.code).toBe("VERSION_CONFLICT");
    expect(templateProbeErr.message).not.toContain("Payroll Private");

    // 4. Legitimate idempotent retry by the SAME owner (User A) still succeeds cleanly with created: false.
    const provisionRetry = await orgStub.provisionDatabase({
      id: "db_secret_m2",
      name: "Payroll Private",
      ownerId: userA.uid,
    });
    expect(provisionRetry.created).toBe(false);
    expect(provisionRetry.database).toMatchObject({
      id: "db_secret_m2",
      name: "Payroll Private",
      ownerId: userA.uid,
      folderId: folder.id,
    });
    expect(await orgStub.getDatabaseSlug("db_secret_m2")).toBe("payroll-private");

    const createRetry = await createDatabase(env, userA, {
      id: "db_secret_m2",
      name: "Payroll Private",
    });
    expect(createRetry).toMatchObject({
      id: "db_secret_m2",
      name: "Payroll Private",
      ownerId: userA.uid,
      folderId: folder.id,
    });
  }, 15_000);

  it("refuses null-owner and in-progress-import probes without revealing copy state", async () => {
    const { orgStub, userA, userB } = await setupMultiUserOrg("m2-null-import");

    await createDatabase(env, userA, { id: "db_secret_m2", name: "Payroll Private" });

    // Null ownerId probes (and existing null-owner rows) are never returned idempotently.
    const nullCallerProbeErr = await failure(
      orgStub.provisionDatabase({ id: "db_secret_m2", name: "probe", ownerId: null }),
    );
    expect(nullCallerProbeErr.code).toBe("VERSION_CONFLICT");

    await orgStub.provisionDatabase({ id: "db_unowned_m2", name: "System Internal", ownerId: null });
    expect(
      (await failure(createDatabase(env, userB, { id: "db_unowned_m2", name: "probe" }))).code,
    ).toBe("VERSION_CONFLICT");
    expect(
      (await failure(orgStub.provisionDatabase({ id: "db_unowned_m2", name: "probe", ownerId: null }))).code,
    ).toBe("VERSION_CONFLICT");

    // An in-progress import owned by User A must refuse User B with generic already-exists
    // without disclosing copy state.
    await orgStub.provisionDatabase({
      id: "db_importing_m2",
      name: "Secret Import",
      ownerId: userA.uid,
      importToken: "tok_secret_m2",
    });
    const importingProbeErr = await failure(
      createDatabase(env, userB, { id: "db_importing_m2", name: "probe" }),
    );
    expect(importingProbeErr.code).toBe("VERSION_CONFLICT");
    expect(importingProbeErr.message).toContain("already exists");
    expect(importingProbeErr.message).not.toContain("being filled");
  }, 15_000);
});
