import { runInDurableObject } from "cloudflare:test";
import { env } from "./env.ts";
import { describe, expect, it } from "vitest";
import { createId, doNames } from "@flamingo/protocol";

/**
 * Organizations were first called tenants. Durable Objects whose storage was written then must
 * come back under the org names the first time a new version constructs them.
 */

/**
 * Rewrite a Durable Object's storage the way an earlier version left it, then construct the class
 * again over that storage, as a deploy does. Its schema setup runs once this event ends.
 */
async function restartFromLegacyStorage(
  stub: DurableObjectStub,
  writeLegacyStorage: (sql: SqlStorage) => void,
): Promise<void> {
  await runInDurableObject(stub, (instance: object, state) => {
    writeLegacyStorage(state.storage.sql);
    const DurableObjectClass = instance.constructor as new (state: DurableObjectState, env: unknown) => object;
    new DurableObjectClass(state, env);
  });
}

function query<T>(stub: DurableObjectStub, sql: string): Promise<T[]> {
  return runInDurableObject(stub, (_instance, state) => state.storage.sql.exec(sql).toArray() as T[]);
}

describe("tenant-era storage", () => {
  it("renames an OrgDO's meta table and rewrites its stored scopes and usage bucket", async () => {
    const orgId = createId("org");
    const orgStub = env.ORG_DO.getByName(doNames.org(orgId));
    await orgStub.initOrg({ orgId, name: "Legacy Org" });

    await restartFromLegacyStorage(orgStub, (sql) => {
      sql.exec("ALTER TABLE _org_meta RENAME TO _tenant_meta");
      sql.exec("ALTER TABLE _tenant_meta RENAME COLUMN org_id TO tenant_id");
      sql.exec(
        `INSERT INTO _api_keys (key_id, secret_hash, principal_id, principal_type, scopes_json, database_id, created_at)
         VALUES ('key_1', 'hash', 'usr_1', 'user', '["tenant:read","org:read","data:read"]', NULL, '2026-01-01T00:00:00Z')`,
      );
      sql.exec(
        `INSERT INTO _oauth_clients (client_id, client_name, redirect_uris_json, grant_types_json, scope, created_at)
         VALUES ('client_1', 'Legacy', '[]', '[]', 'tenant:read data:read', '2026-01-01T00:00:00Z')`,
      );
      sql.exec(
        "INSERT INTO _usage_rollups (bucket_hour, database_id, metric, units) VALUES ('2026-01-01T00', '__tenant__', 'op.read', 3)",
      );
    });

    expect(await orgStub.getInternalOverview()).toMatchObject({ orgId, name: "Legacy Org" });
    expect(await query(orgStub, "SELECT name FROM sqlite_master WHERE name = '_tenant_meta'")).toEqual([]);
    expect(await query(orgStub, "SELECT scopes_json FROM _api_keys")).toEqual([
      { scopes_json: '["org:read","data:read"]' },
    ]);
    expect(await query(orgStub, "SELECT scope FROM _oauth_clients")).toEqual([{ scope: "org:read data:read" }]);
    expect(await query(orgStub, "SELECT database_id FROM _usage_rollups")).toEqual([{ database_id: "__org__" }]);
  });

  it("renames a MemberDO's org column", async () => {
    const orgId = createId("org");
    const memberStub = env.MEMBER_DO.getByName(doNames.member(orgId, "usr_1"));
    await memberStub.upsertMember({ orgId, principalId: "usr_1", principalType: "user", roles: ["member"] });

    await restartFromLegacyStorage(memberStub, (sql) => {
      sql.exec("ALTER TABLE _member_meta RENAME COLUMN org_id TO tenant_id");
    });

    expect(await memberStub.getMember()).toMatchObject({ orgId, principalId: "usr_1" });
  });

  it("renames a UserDO's org links", async () => {
    const userStub = env.USER_DO.getByName(doNames.user(createId("user")));
    await userStub.linkOrg("tnt_legacy");

    await restartFromLegacyStorage(userStub, (sql) => {
      sql.exec("ALTER TABLE _org_links RENAME TO _tenant_links");
      sql.exec("ALTER TABLE _tenant_links RENAME COLUMN org_id TO tenant_id");
    });

    expect((await userStub.listOrgs()).map((o) => o.orgId)).toEqual(["tnt_legacy"]);
  });

  it("renames a DatabaseDO's org meta key", async () => {
    const orgId = createId("org");
    const orgStub = env.ORG_DO.getByName(doNames.org(orgId));
    await orgStub.initOrg({ orgId, name: "Legacy Org" });
    const db = await orgStub.createDatabase({ name: "legacy-db", ownerId: "usr_1" });
    const dbStub = env.DATABASE_DO.getByName(doNames.database(orgId, db.id));

    await restartFromLegacyStorage(dbStub, (sql) => {
      sql.exec("UPDATE _meta SET k = 'tenant_id' WHERE k = 'org_id'");
    });

    expect(await query(dbStub, "SELECT k, v FROM _meta WHERE k IN ('org_id', 'tenant_id')")).toEqual([
      { k: "org_id", v: orgId },
    ]);
  });
});
