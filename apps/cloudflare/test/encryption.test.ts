import { env, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createId,
  doNames,
  type AgentSessionRecord,
  type AuditLogQueryResponse,
  type AuthContext,
  type IdentityValue,
  type OrgEncryptionConfig,
  type RecordEnvelope,
} from "@flamingo/protocol";
import { deriveSecretsKey, encryptSecret, secretFieldAad } from "@flamingo/core";
import { KEY_REVALIDATE_MS, type DatabaseKeyring } from "../src/dos/database-keyring.ts";
import type { DatabaseKeyMaterial } from "../src/dos/database-key-material.ts";
import { apiBinding, parsePageApi } from "../src/dos/page-apis.ts";
import { fakeAws } from "./fake-aws.ts";
import { APP_ORIGIN, fakeBouncer, sessionCookieFrom } from "./fake-bouncer.ts";

/**
 * Customer-managed encryption keys: every database's data key is wrapped by its organization's
 * key provider (the platform key by default, or the organization's own AWS KMS key reached through
 * OIDC federation), and seals `$secret` values, OAuth tokens, and identity and session keys.
 */

const ORIGIN = "https://flamingo.test";
const ISSUER = ORIGIN;
const SECRET = "Bearer ghp_customer_secret_1234";

let restoreFetch: () => void = () => undefined;
beforeEach(() => {
  restoreFetch = fakeAws.install();
  fakeAws.outage = false;
  fakeAws.calls.length = 0;
});
afterEach(() => restoreFetch());

/** A fresh KMS key and a role trusting `orgId`'s tokens, in the fake AWS account. */
async function customerKey(orgId: string, region = "eu-west-1") {
  const keyArn = `arn:aws:kms:${region}:111122223333:key/${crypto.randomUUID()}`;
  const roleArn = `arn:aws:iam::111122223333:role/flamingo-${orgId}`;
  await fakeAws.addKey(keyArn);
  fakeAws.roles.set(roleArn, { issuer: ISSUER, subject: `org:${orgId}`, audience: "sts.amazonaws.com" });
  return { keyArn, roleArn };
}

async function setupOrg(label: string) {
  const orgId = createId("org");
  const ownerId = createId("user");
  const orgStub = env.ORG_DO.getByName(doNames.org(orgId));
  await orgStub.initOrg({ orgId, name: `Encrypted ${label}` });
  await env.MEMBER_DO.getByName(doNames.member(orgId, ownerId)).upsertMember({
    orgId,
    principalId: ownerId,
    principalType: "user",
    roles: ["member"],
    dbGrants: ["*"],
  });
  const owner: AuthContext = {
    orgId,
    principalType: "user",
    uid: ownerId,
    issuer: null,
    member: { id: `mem_${orgId}:${ownerId}`, roles: ["member"], dbGrants: ["*"] },
    dbRoles: [],
    agent: null,
    session: null,
    claims: {},
    scopes: ["*"],
  };

  // An organization admin agent calling the commands over /mcp.
  const admin = await orgStub.registerAgent({
    name: "security-bot",
    kind: "runtime",
    roles: ["admin"],
    scopes: ["org:read", "org:manage", "db:manage", "data:read", "data:write"],
  });
  const tokenRes = await SELF.fetch(`${ORIGIN}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ grant_type: "client_credentials", org_id: orgId, client_id: admin.clientId, client_secret: admin.clientSecret }),
  });
  const { access_token } = (await tokenRes.json()) as { access_token: string };
  let rpcId = 0;
  const mcp = async <T = OrgEncryptionConfig>(name: string, args: Record<string, unknown> = {}) => {
    const res = await SELF.fetch(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${access_token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }),
    });
    const text = await res.text();
    const json = text.startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data: "))!.slice(6);
    const result = (JSON.parse(json) as { result: { isError?: boolean; content: Array<{ text: string }> } }).result;
    const content = result.content[0]!.text;
    // Input the tool schema rejects comes back as text from the MCP SDK, before any command runs.
    return { isError: result.isError === true, body: (content.startsWith("{") ? JSON.parse(content) : content) as T };
  };

  const createDatabase = async (name: string) => {
    const meta = await orgStub.createDatabase({ name, ownerId });
    return { databaseId: meta.id, dbStub: env.DATABASE_DO.getByName(doNames.database(orgId, meta.id)) };
  };
  return { orgId, ownerId, owner, orgStub, mcp, createDatabase };
}

type DbStub = DurableObjectStub<import("../src/dos/database-do.ts").DatabaseDO>;

/** Install an outside API whose Authorization header is a `$secret`. */
async function installSecretApi(dbStub: DbStub, owner: AuthContext, secret = SECRET) {
  await dbStub.createRecord(
    owner,
    "flamingo:apis",
    { hosts: ["api.example.com"], auth: { type: "headers", headers: { Authorization: { $secret: secret } }, query: {} } },
    { id: "example" },
  );
}

/** The secret, as the database decrypts it to call the API. */
async function readSecret(dbStub: DbStub, owner: AuthContext): Promise<string | undefined> {
  const plan = await dbStub.planApiCall(owner, { host: "api.example.com", path: "/v1", method: "GET" });
  return plan.headers.Authorization;
}

async function rejection(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (err) {
    const text = (err as Error).message;
    return JSON.parse(text.slice(text.indexOf("{"))).error as { code: string; retryable: boolean; details: Record<string, unknown> };
  }
  throw new Error("expected a rejection");
}

function keyRows(dbStub: DbStub) {
  return runInDurableObject(dbStub, (_instance, state) =>
    state.storage.sql.exec<{ key_id: string; provider: string; key_ref: string | null; state: string }>(
      "SELECT key_id, provider, key_ref, state FROM _keys",
    ).toArray(),
  );
}

/** Move the database's clock past the revalidation window (time-travel, no sleeping). */
function advanceKeyringClock(dbStub: DbStub, byMs: number) {
  return runInDurableObject(dbStub, (instance) => {
    const keyring = (instance as unknown as { keyring: DatabaseKeyring }).keyring;
    const now = keyring.clock.now();
    keyring.clock = { now: () => now + byMs };
  });
}

/** Construct the DO class again over its storage (as a deploy does), after rewriting it. */
function restartFromStorage(stub: DurableObjectStub, rewrite: (sql: SqlStorage, instance: object) => void | Promise<void>) {
  return runInDurableObject(stub, async (instance: object, state) => {
    await rewrite(state.storage.sql, instance);
    const DurableObjectClass = instance.constructor as new (state: DurableObjectState, env: unknown) => object;
    new DurableObjectClass(state, env);
  });
}

describe("encryption keys", () => {
  it("publishes an OpenID discovery document and JWKS for workload identity", async () => {
    const discovery = (await (await SELF.fetch(`${ORIGIN}/.well-known/openid-configuration`)).json()) as Record<string, unknown>;
    expect(discovery).toMatchObject({
      issuer: ISSUER,
      jwks_uri: `${ISSUER}/.well-known/jwks.json`,
      id_token_signing_alg_values_supported: ["RS256"],
    });
    const jwks = (await (await SELF.fetch(`${ORIGIN}/.well-known/jwks.json`)).json()) as { keys: Array<Record<string, unknown>> };
    expect(jwks.keys).toHaveLength(1);
    expect(jwks.keys[0]).toMatchObject({ kty: "RSA", alg: "RS256", use: "sig", kid: expect.any(String) });
    expect(jwks.keys[0]).not.toHaveProperty("d");
  });

  it("seals secrets under each database's platform-wrapped data key by default", async () => {
    const org = await setupOrg("platform");
    const { dbStub } = await org.createDatabase("default");
    await installSecretApi(dbStub, org.owner);
    expect(await readSecret(dbStub, org.owner)).toBe(SECRET);
    const [key] = await keyRows(dbStub);
    expect(key).toMatchObject({ provider: "platform", key_ref: null, state: "current" });
    const stored = await runInDurableObject(dbStub, (_i, state) =>
      state.storage.sql.exec<{ key_id: string }>("SELECT key_id FROM _secrets").toArray(),
    );
    expect(stored).toEqual([{ key_id: key!.key_id }]);
    expect(fakeAws.calls).toEqual([]);
  });

  it("gives synchronous subkey bytes per purpose once the keyring is ready, until revalidation is due", async () => {
    const org = await setupOrg("sync");
    const { dbStub } = await org.createDatabase("sync");
    const result = await runInDurableObject(dbStub, async (instance) => {
      const keyring = (instance as unknown as { keyring: DatabaseKeyring }).keyring;
      const current = await keyring.ensureReady();
      // What a synchronous storage transaction does with node:crypto in the next wave.
      const records = keyring.subkeySync("records");
      const index = keyring.subkeySync("index", current.keyId);
      const now = keyring.clock.now();
      keyring.clock = { now: () => now + KEY_REVALIDATE_MS + 1 };
      let stale: string | null = null;
      try {
        keyring.subkeySync("records");
      } catch (err) {
        stale = (err as Error).message;
      }
      await keyring.ensureReady();
      return { records: records.length, distinct: records.join() !== index.join(), stale, again: keyring.subkeySync("records").join() === records.join() };
    });
    expect(result).toEqual({ records: 32, distinct: true, stale: expect.stringContaining("ensureReady"), again: true });
  });

  it("keeps secrets sealed before data keys existed readable", async () => {
    const org = await setupOrg("legacy");
    const { databaseId, dbStub } = await org.createDatabase("legacy");
    await installSecretApi(dbStub, org.owner, "Bearer placeholder-0000");

    // The storage an earlier version left: no key id column, values sealed with the HKDF key of SECRETS_KEY.
    const legacyKey = await deriveSecretsKey("test-secrets-key", org.orgId, databaseId);
    const legacy = await encryptSecret(legacyKey, secretFieldAad("flamingo:apis/example", "auth.headers.Authorization"), SECRET);
    await restartFromStorage(dbStub, (sql) => {
      sql.exec("ALTER TABLE _secrets DROP COLUMN key_id");
      sql.exec("UPDATE _secrets SET iv = ?, ct = ?", legacy.iv, legacy.ct);
    });

    expect(await readSecret(dbStub, org.owner)).toBe(SECRET);
    const rows = await runInDurableObject(dbStub, (_i, state) => state.storage.sql.exec("SELECT key_id FROM _secrets").toArray());
    expect(rows).toEqual([{ key_id: "legacy" }]);
    // A new write is sealed with the current data key.
    await dbStub.updateRecord(org.owner, "flamingo:apis/example", { auth: { type: "headers", headers: { Authorization: { $secret: "Bearer rotated-5678" } }, query: {} } });
    expect(await readSecret(dbStub, org.owner)).toBe("Bearer rotated-5678");
    const [key] = await keyRows(dbStub);
    expect(await runInDurableObject(dbStub, (_i, state) => state.storage.sql.exec("SELECT key_id FROM _secrets").toArray())).toEqual([
      { key_id: key!.key_id },
    ]);
  });

  it("sets, reads and removes a customer key with the org_encryption commands", async () => {
    const org = await setupOrg("commands");
    const { keyArn, roleArn } = await customerKey(org.orgId);

    const initial = await org.mcp("org_encryption_get");
    expect(initial).toEqual({
      isError: false,
      body: {
        provider: "platform",
        keyRef: null,
        roleArn: null,
        region: null,
        audience: null,
        status: "active",
        enabledAt: null,
        lastVerifiedAt: null,
        lastError: null,
        trust: { issuer: ISSUER, subject: `org:${org.orgId}`, audience: "sts.amazonaws.com" },
        rewrap: { pending: [] },
      },
    });

    // A failed round trip saves nothing and says how to fix it.
    fakeAws.setKeyState(keyArn, "access-revoked");
    const refused = await org.mcp<{ error: { code: string; details: unknown } }>("org_encryption_set", { provider: "aws-kms", keyArn, roleArn });
    expect(refused.isError).toBe(true);
    expect(refused.body.error).toMatchObject({ code: "ENCRYPTION_KEY_ACCESS_DENIED", details: { provider: "aws-kms", keyRef: keyArn } });
    const untrusted = await org.mcp<{ error: { code: string } }>("org_encryption_set", {
      provider: "aws-kms",
      keyArn,
      roleArn: "arn:aws:iam::111122223333:role/not-trusting-flamingo",
    });
    expect(untrusted.body.error.code).toBe("ENCRYPTION_KEY_ACCESS_DENIED");
    expect((await org.mcp("org_encryption_get")).body.provider).toBe("platform");

    fakeAws.setKeyState(keyArn, "enabled");
    const set = await org.mcp("org_encryption_set", { provider: "aws-kms", keyArn, roleArn });
    expect(set.isError).toBe(false);
    expect(set.body).toMatchObject({
      provider: "aws-kms",
      keyRef: keyArn,
      roleArn,
      region: "eu-west-1",
      audience: "sts.amazonaws.com",
      lastError: null,
      trust: { issuer: ISSUER, subject: `org:${org.orgId}`, audience: "sts.amazonaws.com" },
    });
    expect(set.body.lastVerifiedAt).toEqual(expect.any(String));
    // The round trip went through the customer's key, bound to the organization.
    expect(fakeAws.calls.map((c) => c.operation)).toEqual(
      expect.arrayContaining(["sts:AssumeRoleWithWebIdentity", "kms:Encrypt", "kms:Decrypt"]),
    );
    expect(fakeAws.calls.find((c) => c.operation === "kms:Encrypt")!.encryptionContext).toMatchObject({ "flamingo:org": org.orgId });
    expect((await org.mcp("org_encryption_get")).body.provider).toBe("aws-kms");

    const removed = await org.mcp("org_encryption_remove");
    expect(removed.body).toMatchObject({ provider: "platform", keyRef: null });

    // Every change is audited, with no key material.
    const audit = (await org.orgStub.queryAuditLog({ resourceType: "org", limit: 10 })) as AuditLogQueryResponse;
    expect(audit.entries.map((e) => e.action)).toEqual(["org.encryption.remove", "org.encryption.set"]);
    expect(audit.entries[1]!.details).toMatchObject({ provider: "aws-kms", keyRef: keyArn, roleArn, previousProvider: "platform" });

    // An alias is refused before any call (what it points to could change under wrapped keys).
    fakeAws.calls.length = 0;
    const badArn = await org.mcp<string>("org_encryption_set", { provider: "aws-kms", keyArn: "alias/mine", roleArn });
    expect(badArn).toEqual({ isError: true, body: expect.stringContaining("Expected a KMS key ARN") });
    expect(fakeAws.calls).toEqual([]);
  });

  it("seals and reads secrets of a new database under the customer key", async () => {
    const org = await setupOrg("customer");
    const { keyArn, roleArn } = await customerKey(org.orgId);
    expect((await org.mcp("org_encryption_set", { provider: "aws-kms", keyArn, roleArn })).isError).toBe(false);
    fakeAws.calls.length = 0;

    const { databaseId, dbStub } = await org.createDatabase("customer-db");
    expect(await keyRows(dbStub)).toEqual([expect.objectContaining({ provider: "aws-kms", key_ref: keyArn })]);
    const wrap = fakeAws.calls.find((c) => c.operation === "kms:Encrypt")!;
    expect(wrap.encryptionContext).toEqual({
      "flamingo:org": org.orgId,
      "flamingo:database": databaseId,
      "flamingo:key": (await keyRows(dbStub))[0]!.key_id,
    });

    await installSecretApi(dbStub, org.owner);
    expect(await readSecret(dbStub, org.owner)).toBe(SECRET);

    // OAuth tokens are sealed the same way.
    const github = (await dbStub.createRecord(
      org.owner,
      "flamingo:apis",
      {
        hosts: ["api.github.com"],
        auth: { type: "oauth2", preset: "github", scopes: [], clientId: "Iv1.client", clientSecret: { $secret: "gh_client_secret_xyz" }, tokens: "installer" },
      },
      { id: "github" },
    )) as RecordEnvelope;
    await dbStub.storeApiConnection(
      org.owner,
      "github",
      "installer",
      { accessToken: "gho_customer_token", refreshToken: null, expiresAt: null, scopes: [] },
      apiBinding(parsePageApi(github.data)),
    );
    const plan = await dbStub.planApiCall(org.owner, { host: "api.github.com", path: "/user", method: "GET" });
    expect(plan.headers.Authorization).toBe("Bearer gho_customer_token");
    const connections = await runInDurableObject(dbStub, (_i, state) =>
      state.storage.sql.exec<{ key_id: string; ct: string }>("SELECT key_id, ct FROM _api_connections").toArray(),
    );
    expect(connections[0]!.key_id).toBe((await keyRows(dbStub))[0]!.key_id);
    expect(connections[0]!.ct).not.toContain("gho_customer_token");
  });

  it("stops serving secrets once access to the customer key is revoked and the cache expires", async () => {
    const org = await setupOrg("revoked");
    const { keyArn, roleArn } = await customerKey(org.orgId);
    await org.mcp("org_encryption_set", { provider: "aws-kms", keyArn, roleArn });
    const { dbStub } = await org.createDatabase("revoked-db");
    await installSecretApi(dbStub, org.owner);
    expect(await readSecret(dbStub, org.owner)).toBe(SECRET);

    fakeAws.setKeyState(keyArn, "access-revoked");
    // Within the revalidation window the unwrapped key is still in memory.
    expect(await readSecret(dbStub, org.owner)).toBe(SECRET);

    await advanceKeyringClock(dbStub, KEY_REVALIDATE_MS + 1);
    const denied = await rejection(readSecret(dbStub, org.owner));
    expect(denied).toMatchObject({ code: "ENCRYPTION_KEY_ACCESS_DENIED", retryable: false, details: { provider: "aws-kms", keyRef: keyArn } });
    // It stays denied (the key is not used again until the provider confirms access).
    expect((await rejection(readSecret(dbStub, org.owner))).code).toBe("ENCRYPTION_KEY_ACCESS_DENIED");
    expect((await org.mcp("org_encryption_get")).body.lastError).toMatch(/AccessDeniedException/);

    // Disabled and pending-deletion keys are refusals too; restoring access restores service.
    for (const state of ["disabled", "pending-deletion"] as const) {
      fakeAws.setKeyState(keyArn, state);
      expect((await rejection(readSecret(dbStub, org.owner))).code).toBe("ENCRYPTION_KEY_ACCESS_DENIED");
    }
    fakeAws.setKeyState(keyArn, "enabled");
    expect(await readSecret(dbStub, org.owner)).toBe(SECRET);
  });

  it("reports an outage of the customer's KMS as ENCRYPTION_KEY_UNAVAILABLE", async () => {
    const org = await setupOrg("outage");
    const { keyArn, roleArn } = await customerKey(org.orgId);
    await org.mcp("org_encryption_set", { provider: "aws-kms", keyArn, roleArn });
    const { dbStub } = await org.createDatabase("outage-db");
    await installSecretApi(dbStub, org.owner);

    fakeAws.outage = true;
    await advanceKeyringClock(dbStub, KEY_REVALIDATE_MS + 1);
    const unavailable = await rejection(readSecret(dbStub, org.owner));
    expect(unavailable).toMatchObject({ code: "ENCRYPTION_KEY_UNAVAILABLE", retryable: true, details: { provider: "aws-kms", keyRef: keyArn } });
    // Setting a key during an outage saves nothing either.
    const other = await customerKey(org.orgId);
    const set = await org.mcp<{ error: { code: string } }>("org_encryption_set", { provider: "aws-kms", ...other });
    expect(set.body.error.code).toBe("ENCRYPTION_KEY_UNAVAILABLE");
    expect((await org.mcp("org_encryption_get")).body.keyRef).toBe(keyArn);

    fakeAws.outage = false;
    expect(await readSecret(dbStub, org.owner)).toBe(SECRET);
  });

  it("rewraps existing databases when the organization changes or removes its key, keeping secrets readable", async () => {
    const org = await setupOrg("rewrap");
    const { databaseId, dbStub } = await org.createDatabase("before-cmk");
    await installSecretApi(dbStub, org.owner);
    const [platformKey] = await keyRows(dbStub);

    const { keyArn, roleArn } = await customerKey(org.orgId);
    const set = await org.mcp("org_encryption_set", { provider: "aws-kms", keyArn, roleArn });
    expect(set.isError).toBe(false);
    expect(set.body.status).toBe("rewrapping");
    expect(set.body.rewrap.pending.map((p) => p.databaseId)).toEqual([databaseId]);

    // The fan-out runs from the organization's alarm.
    expect(await runDurableObjectAlarm(org.orgStub)).toBe(true);
    expect(await keyRows(dbStub)).toEqual([{ ...platformKey, provider: "aws-kms", key_ref: keyArn }]);
    expect((await org.mcp("org_encryption_get")).body).toMatchObject({ status: "active", rewrap: { pending: [] } });
    // The same data key, now unwrapped through the customer's key.
    fakeAws.calls.length = 0;
    expect(await readSecret(dbStub, org.owner)).toBe(SECRET);
    expect(fakeAws.calls.map((c) => c.operation)).toContain("kms:Decrypt");

    // A second customer key, then back to the platform key.
    const second = await customerKey(org.orgId);
    await org.mcp("org_encryption_set", { provider: "aws-kms", ...second });
    await runDurableObjectAlarm(org.orgStub);
    expect((await keyRows(dbStub))[0]).toMatchObject({ provider: "aws-kms", key_ref: second.keyArn });
    expect(await readSecret(dbStub, org.owner)).toBe(SECRET);

    await org.mcp("org_encryption_remove");
    await runDurableObjectAlarm(org.orgStub);
    expect((await keyRows(dbStub))[0]).toMatchObject({ provider: "platform", key_ref: null });
    fakeAws.calls.length = 0;
    expect(await readSecret(dbStub, org.owner)).toBe(SECRET);
    expect(fakeAws.calls).toEqual([]);
  });

  it("moves a database in use to the new provider when it next unwraps its key", async () => {
    const org = await setupOrg("lazy-rewrap");
    const { dbStub } = await org.createDatabase("busy");
    await installSecretApi(dbStub, org.owner);
    const { keyArn, roleArn } = await customerKey(org.orgId);
    await org.mcp("org_encryption_set", { provider: "aws-kms", keyArn, roleArn });
    // Before the fan-out reaches it, the database confirms its key again and gets it back rewrapped.
    await advanceKeyringClock(dbStub, KEY_REVALIDATE_MS + 1);
    expect(await readSecret(dbStub, org.owner)).toBe(SECRET);
    expect((await keyRows(dbStub))[0]).toMatchObject({ provider: "aws-kms", key_ref: keyArn });
    // The fan-out then has nothing left to do for it.
    await runDurableObjectAlarm(org.orgStub);
    expect((await org.mcp("org_encryption_get")).body.status).toBe("active");
  });

  it("seals identity and session keys of databases created before data keys, and their $identity values keep verifying", async () => {
    const org = await setupOrg("identity");
    const { dbStub } = await org.createDatabase("identity-db");
    const session = (await dbStub.createSession(org.owner, {
      agentId: org.ownerId,
      participants: [org.ownerId],
      metadata: {},
    })) as AgentSessionRecord;
    const inSession: AuthContext = {
      ...org.owner,
      session: { id: session.id, agentId: org.ownerId, participants: [org.ownerId], status: "active" },
    };
    const before = (await dbStub.createRecord(inSession, "notes", { text: "signed", stamp: { $identity: true } })) as RecordEnvelope;
    const createdBy = before.createdBy as IdentityValue;
    const stamp = (before.data as { stamp: IdentityValue }).stamp;

    // The storage an earlier version left: plaintext JWKs in _meta and _sessions, and no data key.
    await restartFromStorage(dbStub, async (sql, instance) => {
        const material = (instance as unknown as { keyMaterial: DatabaseKeyMaterial }).keyMaterial;
        const keys = await material.identityKeys();
        const ses = sql
          .exec<{ private_key_jwk: string; private_key_sealed: string | null }>(
            "SELECT private_key_jwk, private_key_sealed FROM _sessions WHERE id = ?",
            session.id,
          )
          .one();
        const sessionKey = await material.sessionPrivateKey(session.id, ses);
        {
          sql.exec("DELETE FROM _meta WHERE k IN ('identity_seal_key_sealed', 'db_signing_priv_sealed', 'key_material_sealed')");
          sql.exec("INSERT INTO _meta (k, v) VALUES ('identity_seal_key_jwk', ?)", JSON.stringify(keys.sealKeyJwk));
          sql.exec("INSERT INTO _meta (k, v) VALUES ('db_signing_priv_jwk', ?)", JSON.stringify(keys.dbPrivJwk));
          sql.exec("ALTER TABLE _sessions DROP COLUMN private_key_sealed");
          sql.exec("UPDATE _sessions SET private_key_jwk = ?", JSON.stringify(sessionKey));
          sql.exec("DELETE FROM _keys");
        }
    });

    const recordPath = before.path;
    expect(await dbStub.verifyIdentity(org.owner, createdBy, { path: recordPath, field: "_createdBy" })).toMatchObject({ valid: true });
    expect(await dbStub.verifyIdentity(org.owner, stamp, { path: recordPath, field: "stamp" })).toMatchObject({ valid: true });

    // The plaintext keys are gone, sealed under a new data key; sessions keep signing.
    const after = await runInDurableObject(dbStub, (_i, state) => ({
      meta: state.storage.sql.exec<{ k: string }>("SELECT k FROM _meta WHERE k LIKE '%jwk%' OR k LIKE '%sealed%' ORDER BY k").toArray().map((r) => r.k),
      sessions: state.storage.sql.exec("SELECT private_key_jwk, private_key_sealed IS NOT NULL AS sealed FROM _sessions").toArray(),
      keys: state.storage.sql.exec("SELECT provider FROM _keys").toArray(),
    }));
    expect(after).toEqual({
      meta: ["db_signing_priv_sealed", "db_signing_pub_jwk", "identity_seal_key_sealed", "key_material_sealed"],
      sessions: [{ private_key_jwk: "", sealed: 1 }],
      keys: [{ provider: "platform" }],
    });
    const later = (await dbStub.createRecord(inSession, "notes", {
      text: "signed later",
      stamp: { $identity: true },
    })) as RecordEnvelope;
    expect(
      await dbStub.verifyIdentity(org.owner, (later.data as { stamp: IdentityValue }).stamp, { path: later.path, field: "stamp" }),
    ).toMatchObject({ valid: true });
  });

  it("runs the org_encryption commands for the console's organization settings, as the signed-in user", async () => {
    fakeBouncer.reset();
    const restoreBouncer = fakeBouncer.install();
    try {
      const bouncerOrgId = `org_console_kms_${crypto.randomUUID().slice(0, 8)}`;
      const signIn = async (sub: string, roles: string[]) => {
        const login = await SELF.fetch(`${APP_ORIGIN}/auth/login`, { redirect: "manual" });
        const loc = new URL(login.headers.get("Location")!);
        fakeBouncer.userTokens = {
          id_token: fakeBouncer.signIdToken({
            sub,
            aud: APP_ORIGIN,
            nonce: loc.searchParams.get("nonce"),
            org_id: bouncerOrgId,
            org_name: "Console KMS Org",
            role: roles[0]!,
            roles,
            name: sub,
          }),
          access_token: `at_${sub}`,
          token_type: "Bearer",
          expires_in: 3600,
        };
        const callback = await SELF.fetch(`${APP_ORIGIN}/auth/callback?code=code_${sub}&state=${loc.searchParams.get("state")}`, {
          headers: { Cookie: login.headers.get("Set-Cookie")!.split(";")[0]! },
          redirect: "manual",
        });
        const cookie = sessionCookieFrom(callback)!;
        return async <T = OrgEncryptionConfig>(method: "GET" | "PUT" | "DELETE", body?: unknown) => {
          const res = await SELF.fetch(`${APP_ORIGIN}/api/console/org/encryption`, {
            method,
            headers: { Cookie: cookie, Origin: APP_ORIGIN, "Content-Type": "application/json" },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          });
          return { status: res.status, body: (await res.json()) as T };
        };
      };
      const admin = await signIn("usr_kms_admin", ["admin"]);
      const member = await signIn("usr_kms_member", ["member"]);
      type Refusal = { error: { code: string; message: string; hint?: string; details: Record<string, unknown> } };

      // Every member reads the state and the trust values.
      const initial = await member("GET");
      expect(initial.status).toBe(200);
      expect(initial.body).toMatchObject({ provider: "platform", status: "active", trust: { issuer: ISSUER, audience: "sts.amazonaws.com" } });
      const orgId = initial.body.trust.subject.replace(/^org:/, "");
      const { keyArn, roleArn } = await customerKey(orgId);

      // Only admins change it.
      const forbidden = await member<Refusal>("PUT", { provider: "aws-kms", keyArn, roleArn });
      expect(forbidden.status).toBe(403);
      expect(forbidden.body.error.code).toBe("FORBIDDEN_SCOPE");

      // The command's own validation runs before any AWS call.
      fakeAws.calls.length = 0;
      const malformed = await admin<Refusal>("PUT", { provider: "aws-kms", keyArn: "alias/mine", roleArn });
      expect(malformed.status).toBe(400);
      expect(malformed.body.error).toMatchObject({ code: "INVALID_QUERY", message: expect.stringContaining("Expected a KMS key ARN") });
      expect(fakeAws.calls).toEqual([]);

      // A failed round trip comes back as the canonical envelope, with a hint, and saves nothing.
      const untrusted = await admin<Refusal>("PUT", { provider: "aws-kms", keyArn, roleArn: "arn:aws:iam::111122223333:role/not-trusting-flamingo" });
      expect(untrusted.status).toBe(403);
      expect(untrusted.body.error).toMatchObject({ code: "ENCRYPTION_KEY_ACCESS_DENIED", hint: expect.any(String), details: { provider: "aws-kms", keyRef: keyArn } });
      expect((await admin("GET")).body.provider).toBe("platform");

      const saved = await admin("PUT", { provider: "aws-kms", keyArn, roleArn });
      expect(saved.status).toBe(200);
      expect(saved.body).toMatchObject({ provider: "aws-kms", keyRef: keyArn, roleArn, lastVerifiedAt: expect.any(String) });

      const removed = await admin("DELETE");
      expect(removed.status).toBe(200);
      expect(removed.body).toMatchObject({ provider: "platform", keyRef: null });

      // The audit log records the console as the source, and the signed-in user as the actor.
      const audit = (await env.ORG_DO.getByName(doNames.org(orgId)).queryAuditLog({ resourceType: "org", limit: 10 })) as AuditLogQueryResponse;
      expect(audit.entries.map((e) => [e.action, e.actor.source])).toEqual([
        ["org.encryption.remove", "console"],
        ["org.encryption.set", "console"],
      ]);
    } finally {
      restoreBouncer();
    }
  });
});
