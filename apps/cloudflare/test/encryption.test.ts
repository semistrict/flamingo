import { runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { env } from "./env.ts";
import { describe, expect, it } from "vitest";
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
import { buildFlamingoBackend } from "../src/backend.ts";
import { rollbackDatabase } from "../src/rollback.ts";
import { fakeAws } from "./fake-aws.ts";
import { APP_ORIGIN, fakeBouncer, sessionCookieFrom } from "./fake-bouncer.ts";
import {
  advanceKeyringClock,
  customerKey,
  drainAlarms,
  dueTasks,
  encryptingOrg,
  installSecretApi,
  interceptDataKeys,
  ISSUER,
  keyRows,
  ORIGIN,
  readSecret,
  rejection,
  restartFromStorage,
  runRewraps,
  runScheduledTasksNow,
  SECRET,
  setupOrg,
  SYSTEM_ACTOR,
  turnOnCustomerKeyAndSettle,
  useFakeAws,
} from "./encryption-helpers.ts";

/**
 * Customer-managed encryption keys: every database's data key is wrapped by its organization's
 * key provider (the platform key by default, or the organization's own AWS KMS key reached through
 * OIDC federation), and seals `$secret` values, OAuth tokens, and identity and session keys.
 */

useFakeAws();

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
    expect(result).toEqual({ records: 32, distinct: true, stale: expect.stringContaining("could not be confirmed again"), again: true });
  });

  it("revalidates a key ahead of its window's end, so every entry starts with headroom", async () => {
    const org = await setupOrg("headroom");
    const { keyArn, roleArn } = await customerKey(org.orgId);
    await org.mcp("org_manage", { action: "set_encryption", provider: "aws-kms", keyArn, roleArn });
    const { dbStub } = await org.createDatabase("headroom-db");
    await dbStub.createRecord(org.owner, "notes", { text: "hi" }, { id: "n1" });

    // Moments before the window ends: the entry confirms access first, instead of starting on a key about to lapse.
    await advanceKeyringClock(dbStub, KEY_REVALIDATE_MS - 1_000);
    fakeAws.calls.length = 0;
    expect(await dbStub.getRecord(org.owner, "notes/n1")).toMatchObject({ data: { text: "hi" } });
    expect(fakeAws.calls.map((c) => c.operation)).toContain("kms:Decrypt");

    // A provider that cannot be reached right then does not cut the remaining window short.
    await advanceKeyringClock(dbStub, KEY_REVALIDATE_MS - 1_000);
    fakeAws.outage = true;
    expect(await dbStub.getRecord(org.owner, "notes/n1")).toMatchObject({ data: { text: "hi" } });
    fakeAws.outage = false;
  });

  it("fails a call whose key access was refused or lapsed partway with the key error, not an internal one", async () => {
    const org = await setupOrg("lapsed");
    const { keyArn, roleArn } = await customerKey(org.orgId);
    await org.mcp("org_manage", { action: "set_encryption", provider: "aws-kms", keyArn, roleArn });
    const { dbStub } = await org.createDatabase("lapsed-db");
    const subkeyOutcome = () =>
      runInDurableObject(dbStub, (instance) => {
        try {
          (instance as unknown as { keyring: DatabaseKeyring }).keyring.subkeySync("records");
          return "ok";
        } catch (err) {
          return (err as { code?: string }).code ?? "unknown";
        }
      });
    // The window ends during a long call: retryable.
    await runInDurableObject(dbStub, async (instance) => {
      const keyring = (instance as unknown as { keyring: DatabaseKeyring }).keyring;
      await keyring.ensureReady();
      const start = keyring.clock.now();
      keyring.clock = { now: () => start + KEY_REVALIDATE_MS + 1 };
    });
    const lapsed = await subkeyOutcome();
    // Meanwhile another entry learns that access was revoked: a call still running sees that refusal.
    fakeAws.setKeyState(keyArn, "access-revoked");
    expect((await rejection(dbStub.getRecord(org.owner, "notes/none"))).code).toBe("ENCRYPTION_KEY_ACCESS_DENIED");
    const codes = { lapsed, revoked: await subkeyOutcome() };
    expect(codes).toEqual({ lapsed: "ENCRYPTION_KEY_UNAVAILABLE", revoked: "ENCRYPTION_KEY_ACCESS_DENIED" });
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

  it("moves secrets and OAuth tokens sealed before data keys existed under the customer key, so revoking it covers them", async () => {
    const org = await setupOrg("legacy-revoked");
    const { keyArn, roleArn } = await customerKey(org.orgId);
    await org.mcp("org_manage", { action: "set_encryption", provider: "aws-kms", keyArn, roleArn });
    const { databaseId, dbStub } = await org.createDatabase("legacy-cmk");
    await installSecretApi(dbStub, org.owner, "Bearer placeholder-0000");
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
      { accessToken: "gho_placeholder", refreshToken: null, expiresAt: null, scopes: [] },
      apiBinding(parsePageApi(github.data)),
    );
    const githubToken = async () =>
      (await dbStub.planApiCall(org.owner, { host: "api.github.com", path: "/user", method: "GET" })).headers.Authorization;

    // What an earlier version left: values sealed with the key derived straight from SECRETS_KEY.
    const legacyKey = await deriveSecretsKey("test-secrets-key", org.orgId, databaseId);
    const secret = await encryptSecret(legacyKey, secretFieldAad("flamingo:apis/example", "auth.headers.Authorization"), SECRET);
    const tokens = { accessToken: "gho_legacy_token", refreshToken: null, expiresAt: null, scopes: [] };
    const connection = await encryptSecret(legacyKey, "flamingo:apis/github#connection:installer", JSON.stringify(tokens));
    const legacyRows = (sql: SqlStorage) =>
      sql
        .exec<{ n: number }>(
          "SELECT (SELECT COUNT(*) FROM _secrets WHERE key_id = 'legacy') + (SELECT COUNT(*) FROM _api_connections WHERE key_id = 'legacy') AS n",
        )
        .one().n;
    // What starting the database does (its constructor), run on the live instance.
    const startUp = (instance: object) => (instance as unknown as { scheduleLegacyResealSync(): void }).scheduleLegacyResealSync();
    await runInDurableObject(dbStub, (instance, state) => {
      const sql = state.storage.sql;
      sql.exec(
        "UPDATE _secrets SET key_id = 'legacy', iv = ?, ct = ? WHERE record_path = 'flamingo:apis/example'",
        secret.iv,
        secret.ct,
      );
      sql.exec("UPDATE _api_connections SET key_id = 'legacy', iv = ?, ct = ?", connection.iv, connection.ct);
      sql.exec("DELETE FROM _meta WHERE k = 'legacy_secrets_resealed'");
      startUp(instance);
    });

    // Even before they move, reading them needs the customer key.
    fakeAws.setKeyState(keyArn, "access-revoked");
    await advanceKeyringClock(dbStub, KEY_REVALIDATE_MS + 1);
    expect((await rejection(readSecret(dbStub, org.owner))).code).toBe("ENCRYPTION_KEY_ACCESS_DENIED");
    expect((await rejection(githubToken())).code).toBe("ENCRYPTION_KEY_ACCESS_DENIED");
    fakeAws.setKeyState(keyArn, "enabled");

    // The database moves them on its own, with nobody using it (from its alarm, which the test runs).
    await runScheduledTasksNow(dbStub);
    const legacyLeft = () => runInDurableObject(dbStub, (_i, state) => legacyRows(state.storage.sql));
    for (let i = 0; i < 20 && (await legacyLeft()) > 0; i++) await runScheduledTasksNow(dbStub);
    expect(await legacyLeft()).toBe(0);
    const [key] = await keyRows(dbStub);
    expect(await readSecret(dbStub, org.owner)).toBe(SECRET);
    expect(await githubToken()).toBe("Bearer gho_legacy_token");
    const keyIds = await runInDurableObject(dbStub, (_i, state) =>
      state.storage.sql.exec<{ key_id: string }>("SELECT key_id FROM _secrets UNION SELECT key_id FROM _api_connections").toArray(),
    );
    expect(keyIds).toEqual([{ key_id: key!.key_id }]);

    // Revoking the customer key now cuts them off like every other secret.
    fakeAws.setKeyState(keyArn, "access-revoked");
    await advanceKeyringClock(dbStub, KEY_REVALIDATE_MS + 1);
    expect((await rejection(readSecret(dbStub, org.owner))).code).toBe("ENCRYPTION_KEY_ACCESS_DENIED");
    expect((await rejection(githubToken())).code).toBe("ENCRYPTION_KEY_ACCESS_DENIED");

    // Once none are left, starting the database looks no further than its marker.
    fakeAws.setKeyState(keyArn, "enabled");
    const restarted = await runInDurableObject(dbStub, (instance, state) => {
      startUp(instance);
      return {
        marker: state.storage.sql.exec("SELECT v FROM _meta WHERE k = 'legacy_secrets_resealed'").toArray(),
        tasks: state.storage.sql.exec("SELECT kind FROM _scheduled_tasks WHERE kind = 'reseal_secrets'").toArray(),
      };
    });
    expect(restarted).toEqual({ marker: [{ v: "1" }], tasks: [] });
  });

  it("sets, reads and removes a customer key with the org_encryption commands", async () => {
    const org = await setupOrg("commands");
    const { keyArn, roleArn } = await customerKey(org.orgId);

    const initial = await org.mcp("org_inspect", { section: "encryption" });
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
        dataEncryption: { pending: [] },
      },
    });

    // A failed round trip saves nothing and says how to fix it.
    fakeAws.setKeyState(keyArn, "access-revoked");
    const refused = await org.mcp<{ error: { code: string; details: unknown } }>("org_manage", { action: "set_encryption", provider: "aws-kms", keyArn, roleArn });
    expect(refused.isError).toBe(true);
    expect(refused.body.error).toMatchObject({ code: "ENCRYPTION_KEY_ACCESS_DENIED", details: { provider: "aws-kms", keyRef: keyArn } });
    const untrusted = await org.mcp<{ error: { code: string } }>("org_manage", {
      action: "set_encryption",
      provider: "aws-kms",
      keyArn,
      roleArn: "arn:aws:iam::111122223333:role/not-trusting-flamingo",
    });
    expect(untrusted.body.error.code).toBe("ENCRYPTION_KEY_ACCESS_DENIED");
    expect((await org.mcp("org_inspect", { section: "encryption" })).body.provider).toBe("platform");

    fakeAws.setKeyState(keyArn, "enabled");
    const set = await org.mcp("org_manage", { action: "set_encryption", provider: "aws-kms", keyArn, roleArn });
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
    expect((await org.mcp("org_inspect", { section: "encryption" })).body.provider).toBe("aws-kms");

    const removed = await org.mcp("org_manage", { action: "remove_encryption" });
    expect(removed.body).toMatchObject({ provider: "platform", keyRef: null });

    // Every change is audited, with no key material.
    const audit = (await org.orgStub.queryAuditLog({ resourceType: "org", limit: 10 })) as AuditLogQueryResponse;
    expect(audit.entries.map((e) => e.action)).toEqual(["org.encryption.remove", "org.encryption.set"]);
    expect(audit.entries[1]!.details).toMatchObject({ provider: "aws-kms", keyRef: keyArn, roleArn, previousProvider: "platform" });

    // An alias is refused before any call (what it points to could change under wrapped keys).
    fakeAws.calls.length = 0;
    const badArn = await org.mcp<{ error: { code: string; message: string } }>("org_manage", { action: "set_encryption", provider: "aws-kms", keyArn: "alias/mine", roleArn });
    expect(badArn).toMatchObject({ isError: true, body: { error: { code: "INVALID_QUERY", message: expect.stringContaining("Expected a KMS key ARN") } } });
    expect(fakeAws.calls).toEqual([]);
  });

  it("seals and reads secrets of a new database under the customer key", async () => {
    const org = await setupOrg("customer");
    const { keyArn, roleArn } = await customerKey(org.orgId);
    expect((await org.mcp("org_manage", { action: "set_encryption", provider: "aws-kms", keyArn, roleArn })).isError).toBe(false);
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
    await org.mcp("org_manage", { action: "set_encryption", provider: "aws-kms", keyArn, roleArn });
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
    expect((await org.mcp("org_inspect", { section: "encryption" })).body.lastError).toMatch(/AccessDeniedException/);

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
    await org.mcp("org_manage", { action: "set_encryption", provider: "aws-kms", keyArn, roleArn });
    const { dbStub } = await org.createDatabase("outage-db");
    await installSecretApi(dbStub, org.owner);

    fakeAws.outage = true;
    await advanceKeyringClock(dbStub, KEY_REVALIDATE_MS + 1);
    const unavailable = await rejection(readSecret(dbStub, org.owner));
    expect(unavailable).toMatchObject({ code: "ENCRYPTION_KEY_UNAVAILABLE", retryable: true, details: { provider: "aws-kms", keyRef: keyArn } });
    // Setting a key during an outage saves nothing either.
    const other = await customerKey(org.orgId);
    const set = await org.mcp<{ error: { code: string } }>("org_manage", { action: "set_encryption", provider: "aws-kms", ...other });
    expect(set.body.error.code).toBe("ENCRYPTION_KEY_UNAVAILABLE");
    expect((await org.mcp("org_inspect", { section: "encryption" })).body.keyRef).toBe(keyArn);

    fakeAws.outage = false;
    expect(await readSecret(dbStub, org.owner)).toBe(SECRET);
  });

  it("answers a retried database initialization without calling the key provider", async () => {
    const org = await setupOrg("init-retry");
    const { keyArn, roleArn } = await customerKey(org.orgId);
    await org.mcp("org_manage", { action: "set_encryption", provider: "aws-kms", keyArn, roleArn });
    const { databaseId, dbStub } = await org.createDatabase("retried");
    const [key] = await keyRows(dbStub);

    // The retry comes after the key's revalidation window, while the provider is down.
    await advanceKeyringClock(dbStub, KEY_REVALIDATE_MS + 1);
    fakeAws.outage = true;
    fakeAws.calls.length = 0;
    expect(await dbStub.initialize({ orgId: org.orgId, databaseId, name: "retried", ownerId: org.ownerId })).toEqual({
      initialized: true,
      databaseId,
    });
    expect(fakeAws.calls).toEqual([]);
    expect(await keyRows(dbStub)).toEqual([key]);
  });

  it("rewraps existing databases when the organization changes or removes its key, keeping secrets readable", async () => {
    const org = await setupOrg("rewrap");
    const { databaseId, dbStub } = await org.createDatabase("before-cmk");
    await installSecretApi(dbStub, org.owner);
    const [platformKey] = await keyRows(dbStub);

    const { keyArn, roleArn } = await customerKey(org.orgId);
    const set = await org.mcp("org_manage", { action: "set_encryption", provider: "aws-kms", keyArn, roleArn });
    expect(set.isError).toBe(false);
    expect(set.body.status).toBe("rewrapping");
    expect(set.body.rewrap.pending.map((p) => p.databaseId)).toEqual([databaseId]);

    // The fan-out runs from the organization's alarm.
    await runRewraps(org.orgStub);
    expect(await keyRows(dbStub)).toEqual([{ ...platformKey, provider: "aws-kms", key_ref: keyArn }]);
    // Its data was encrypted all along, under that data key: a rewrap is all it takes, nothing is re-encrypted.
    expect((await org.mcp("org_inspect", { section: "encryption" })).body).toMatchObject({ status: "active", rewrap: { pending: [] }, dataEncryption: { pending: [] } });
    expect(await dueTasks(dbStub)).not.toContain("encrypt_data");
    // The same data key, now unwrapped through the customer's key.
    fakeAws.calls.length = 0;
    await advanceKeyringClock(dbStub, KEY_REVALIDATE_MS + 1);
    expect(await readSecret(dbStub, org.owner)).toBe(SECRET);
    expect(fakeAws.calls.map((c) => c.operation)).toContain("kms:Decrypt");

    // A second customer key, then back to the platform key.
    const second = await customerKey(org.orgId);
    await org.mcp("org_manage", { action: "set_encryption", provider: "aws-kms", ...second });
    await runRewraps(org.orgStub);
    expect((await keyRows(dbStub))[0]).toMatchObject({ provider: "aws-kms", key_ref: second.keyArn });
    expect(await readSecret(dbStub, org.owner)).toBe(SECRET);

    await org.mcp("org_manage", { action: "remove_encryption" });
    await runRewraps(org.orgStub);
    expect((await keyRows(dbStub))[0]).toMatchObject({ provider: "platform", key_ref: null });
    fakeAws.calls.length = 0;
    expect(await readSecret(dbStub, org.owner)).toBe(SECRET);
    expect(fakeAws.calls).toEqual([]);
  });

  it("moves a database created while the organization changes its key, before it is in the organization's catalog", async () => {
    const org = await setupOrg("create-during-change");
    const { keyArn, roleArn } = await customerKey(org.orgId);
    const databaseId = createId("database");
    const dbStub = env.DATABASE_DO.getByName(doNames.database(org.orgId, databaseId));
    // The key provider changes right after the organization wrapped the new database's first key.
    await interceptDataKeys(dbStub, async (orgStub) => {
      await orgStub.setEncryption({ config: { provider: "aws-kms", keyArn, roleArn }, issuer: ISSUER, actor: SYSTEM_ACTOR });
    });
    await org.orgStub.createDatabase({ name: "racing", ownerId: org.ownerId, id: databaseId });
    expect(await keyRows(dbStub)).toEqual([expect.objectContaining({ provider: "platform" })]);

    expect((await org.mcp("org_inspect", { section: "encryption" })).body.rewrap.pending.map((p) => p.databaseId)).toEqual([databaseId]);
    await runRewraps(org.orgStub);
    expect(await keyRows(dbStub)).toEqual([expect.objectContaining({ provider: "aws-kms", key_ref: keyArn })]);
  });

  it("keeps a database queued while its first key is being created, so a provider change cannot miss it", async () => {
    const org = await setupOrg("first-key-during-change");
    const { databaseId, dbStub } = await org.createDatabase("first-key");
    // A database from before data keys: in the catalog, with no key until first use.
    await runInDurableObject(dbStub, (instance) => (instance as unknown as { keyring: DatabaseKeyring }).keyring.purgeSync());
    const { keyArn, roleArn } = await customerKey(org.orgId);
    // The provider changes, and the fan-out runs, after the first key was wrapped and before it is stored.
    await interceptDataKeys(dbStub, async (orgStub) => {
      await orgStub.setEncryption({ config: { provider: "aws-kms", keyArn, roleArn }, issuer: ISSUER, actor: SYSTEM_ACTOR });
      await runRewraps(orgStub);
    });
    await runInDurableObject(dbStub, (instance) => (instance as unknown as { keyring: DatabaseKeyring }).keyring.ensureReady());
    expect(await keyRows(dbStub)).toEqual([expect.objectContaining({ provider: "platform" })]);

    expect((await org.mcp("org_inspect", { section: "encryption" })).body.rewrap.pending.map((p) => p.databaseId)).toEqual([databaseId]);
    await runInDurableObject(org.orgStub, (_i, state) => state.storage.sql.exec("UPDATE _key_rewraps SET next_attempt_at = 0"));
    await runRewraps(org.orgStub);
    expect(await keyRows(dbStub)).toEqual([expect.objectContaining({ provider: "aws-kms", key_ref: keyArn })]);
    expect((await org.mcp("org_inspect", { section: "encryption" })).body.rewrap.pending).toEqual([]);
  });

  it("queues a rolled-back database for a rewrap, since the rollback may restore a key wrapped by a key the organization left", async () => {
    const org = await encryptingOrg("rollback-rewrap");
    const { databaseId, dbStub } = await org.createDatabase("rolled-back");
    await installSecretApi(dbStub, org.owner);
    const checkpoint = await dbStub.createCheckpoint(org.owner, "under the first customer key");
    const [firstKeyRow] = await runInDurableObject(dbStub, (_i, state) =>
      state.storage.sql.exec<{ key_id: string; provider: string; key_ref: string | null; wrapped: string }>("SELECT key_id, provider, key_ref, wrapped FROM _keys").toArray(),
    );
    expect(firstKeyRow).toMatchObject({ provider: "aws-kms", key_ref: org.keyArn });
    const { keyArn: secondKey } = await turnOnCustomerKeyAndSettle(org, dbStub);
    expect((await org.mcp("org_inspect", { section: "encryption" })).body.status).toBe("active");

    await dbStub.rollbackToCheckpoint(org.owner, checkpoint.checkpointId);
    // A point-in-time restore brings back the whole database, its `_keys` too: here, as the checkpoint had them.
    await runInDurableObject(dbStub, (_i, state) =>
      state.storage.sql.exec(
        "UPDATE _keys SET provider = ?, key_ref = ?, wrapped = ? WHERE key_id = ?",
        firstKeyRow!.provider,
        firstKeyRow!.key_ref,
        firstKeyRow!.wrapped,
        firstKeyRow!.key_id,
      ),
    );
    expect((await org.mcp("org_inspect", { section: "encryption" })).body).toMatchObject({ status: "rewrapping", rewrap: { pending: [{ databaseId }] } });
    await runRewraps(org.orgStub);
    expect((await keyRows(dbStub))[0]).toMatchObject({ provider: "aws-kms", key_ref: secondKey });
    await drainAlarms(dbStub);
    expect((await org.mcp("org_inspect", { section: "encryption" })).body.status).toBe("active");
    expect(await readSecret(dbStub, org.owner)).toBe(SECRET);
  });

  it("keeps a rolled-back database queued when the organization's rewrap runs while the rollback queues it", async () => {
    const org = await encryptingOrg("rollback-rewrap-race");
    const { databaseId, dbStub } = await org.createDatabase("racing");
    const checkpoint = await dbStub.createCheckpoint(org.owner, "checkpoint");
    const queued = () =>
      runInDurableObject(org.orgStub, (_i, state) =>
        state.storage.sql.exec("SELECT database_id FROM _key_rewraps WHERE database_id = ?", databaseId).toArray().length,
      );
    // The organization's alarm runs the rewrap right after the rollback queued it, before the
    // restore is armed (by standing in for the database's organization binding).
    let ranBetween = false;
    await runInDurableObject(dbStub, (instance: object) => {
      const target = instance as { env: typeof env };
      const real = target.env;
      target.env = {
        ...real,
        ORG_DO: {
          getByName: (name: string) =>
            new Proxy(real.ORG_DO.getByName(name), {
              get: (stub, prop) =>
                prop === "enqueueKeyRewrap"
                  ? async (id: string) => {
                      await stub.enqueueKeyRewrap(id);
                      // This runs in the database's context: reach the organization through a stub made here.
                      await runDurableObjectAlarm(env.ORG_DO.getByName(doNames.org(org.orgId)));
                      ranBetween = true;
                    }
                  : Reflect.get(stub, prop),
            }),
        } as unknown as typeof real.ORG_DO,
      };
    });
    await dbStub.rollbackToCheckpoint(org.owner, checkpoint.checkpointId);
    expect(ranBetween).toBe(true);
    // That run could not take the keys about to be replaced: the database is still queued for the restored ones.
    expect(await queued()).toBe(1);
    expect((await org.mcp("org_inspect", { section: "encryption" })).body.rewrap.pending).toEqual([
      expect.objectContaining({ databaseId, lastError: expect.stringContaining("being restored") }),
    ]);
    // Once restored (here: the local fallback, no restore armed), the rewrap goes through.
    await runInDurableObject(org.orgStub, (_i, state) => state.storage.sql.exec("UPDATE _key_rewraps SET next_attempt_at = 0"));
    await runRewraps(org.orgStub);
    expect(await queued()).toBe(0);
  });

  it("refuses a change of the organization's key to a non-admin at the backend itself, not only in the commands", async () => {
    const org = await setupOrg("backend-admin");
    const { keyArn, roleArn } = await customerKey(org.orgId);
    // The owner is a plain member of the organization.
    const backend = buildFlamingoBackend(env, ORIGIN);
    await expect(backend.orgEncryptionSet(org.owner, { provider: "aws-kms", keyArn, roleArn })).rejects.toMatchObject({ code: "FORBIDDEN_SCOPE" });
    await expect(backend.orgEncryptionRemove(org.owner)).rejects.toMatchObject({ code: "FORBIDDEN_SCOPE" });
    expect((await org.mcp("org_inspect", { section: "encryption" })).body.provider).toBe("platform");
  });

  it("refuses to list its keys while a restore is pending, so a rewrap waits for the restored ones", async () => {
    const org = await setupOrg("restore-pending");
    const { dbStub } = await org.createDatabase("restoring");
    await runInDurableObject(dbStub, (instance) => {
      (instance as unknown as { restorePending: boolean }).restorePending = true;
    });
    expect(await rejection(dbStub.listWrappedKeys())).toMatchObject({ code: "VERSION_CONFLICT", retryable: true });
  });

  it("moves a database in use to the new provider when it next unwraps its key", async () => {
    const org = await setupOrg("lazy-rewrap");
    const { dbStub } = await org.createDatabase("busy");
    await installSecretApi(dbStub, org.owner);
    const { keyArn, roleArn } = await customerKey(org.orgId);
    await org.mcp("org_manage", { action: "set_encryption", provider: "aws-kms", keyArn, roleArn });
    // Before the fan-out reaches it, the database confirms its key again and gets it back rewrapped.
    await advanceKeyringClock(dbStub, KEY_REVALIDATE_MS + 1);
    expect(await readSecret(dbStub, org.owner)).toBe(SECRET);
    expect((await keyRows(dbStub))[0]).toMatchObject({ provider: "aws-kms", key_ref: keyArn });
    // The fan-out then has nothing left to do for it; the database re-encrypts its data on its own.
    await runRewraps(org.orgStub);
    await drainAlarms(dbStub);
    expect((await org.mcp("org_inspect", { section: "encryption" })).body.status).toBe("active");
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
      meta: ["db_signing_priv_sealed", "db_signing_pub_jwk", "identity_seal_key_sealed", "key_material_sealed", "legacy_secrets_resealed"],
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

      // Only admins change it, and a member learns that first, whatever they sent.
      const forbidden = await member<Refusal>("PUT", { provider: "aws-kms", keyArn, roleArn });
      expect(forbidden.status).toBe(403);
      expect(forbidden.body.error.code).toBe("FORBIDDEN_SCOPE");
      const forbiddenMalformed = await member<Refusal>("PUT", { provider: "aws-kms", keyArn: "alias/mine", roleArn });
      expect(forbiddenMalformed.status).toBe(403);
      expect(forbiddenMalformed.body.error.code).toBe("FORBIDDEN_SCOPE");
      expect((await member<Refusal>("DELETE")).body.error.code).toBe("FORBIDDEN_SCOPE");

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
      // The console shows hints verbatim: they name no field paths or tools.
      expect(untrusted.body.error.hint).not.toMatch(/details\.|org_encryption_/);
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

  it("restarts the database after arming a restore, and records the rollback in the restored session", async () => {
    const org = await setupOrg("rollback-restart");
    const { databaseId, dbStub } = await org.createDatabase("restart");
    const checkpoint = await dbStub.createCheckpoint(org.owner, "before");
    // Point-in-time restores exist only on the platform: here arming one succeeds and does nothing,
    // and this session is marked to tell whether the object restarted.
    const armed: string[] = [];
    await runInDurableObject(dbStub, (instance, state) => {
      (instance as unknown as { marked: boolean }).marked = true;
      state.storage.onNextSessionRestoreBookmark = async (bookmark: string) => {
        armed.push(bookmark);
        return "undo";
      };
    });

    const result = await rollbackDatabase(env, org.owner, databaseId, checkpoint.checkpointId);
    expect(result).toEqual({ restored: true, checkpointId: checkpoint.checkpointId, bookmark: checkpoint.bookmark });
    expect(armed).toEqual([checkpoint.bookmark]);
    // The session that armed the restore is gone: a new one (which the platform starts restored)
    // serves, through a new stub (one that saw its object reset is not reused).
    const restarted = env.DATABASE_DO.getByName(doNames.database(org.orgId, databaseId));
    expect(await runInDurableObject(restarted, (instance) => (instance as unknown as { marked?: boolean }).marked)).toBeUndefined();
    // The rollback is recorded there, once (an entry written by the old session would be restored away).
    const audit = (await restarted.queryAuditLog(org.owner, { action: "checkpoint.rollback" })) as AuditLogQueryResponse;
    expect(audit.entries).toEqual([
      expect.objectContaining({ resourceId: checkpoint.checkpointId, resourceName: "before", details: { bookmark: checkpoint.bookmark, label: "before" } }),
    ]);
  });
});
