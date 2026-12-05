import { describe, expect, it } from "vitest";
import { compileRules, DatabaseRules, type RulesDocument } from "./index.ts";
import {
  collectSecretRefs,
  getAtFieldPath,
  setAtFieldPath,
  decryptSecret,
  deriveSecretsKey,
  encryptSecret,
  planSecretWrites,
  secretFieldAad,
  stripSecrets,
} from "./secrets.ts";
import type { AuthContext } from "@flamingo/protocol";

const NOW = "2026-12-05T00:00:00.000Z";

describe("$secret write planning", () => {
  it("replaces plaintexts with markers and reports them for encryption", () => {
    const plan = planSecretWrites(
      { hosts: ["api.github.com"], auth: { headers: { Authorization: { $secret: "Bearer ghp_abcd1234" } } } },
      null,
      NOW,
    );
    expect(plan.data).toEqual({
      hosts: ["api.github.com"],
      auth: { headers: { Authorization: { $secret: true, hint: "…1234", setAt: NOW } } },
    });
    expect(plan.writes).toEqual([{ fieldPath: "auth.headers.Authorization", plaintext: "Bearer ghp_abcd1234" }]);
    expect(plan.fieldPaths).toEqual(["auth.headers.Authorization"]);
  });

  it("keeps a stored secret when its marker is written back, with the stored hint", () => {
    const existing = { list: [{ key: { $secret: true, hint: "…9999", setAt: "2026-01-01T00:00:00.000Z" } }] };
    const plan = planSecretWrites({ list: [{ key: { $secret: true, hint: "…fake" } }] }, existing, NOW);
    expect(plan.data).toEqual(existing);
    expect(plan.writes).toEqual([]);
    expect(plan.fieldPaths).toEqual(["list[0].key"]);
  });

  it("rejects markers that point at no stored secret, and malformed $secret values", () => {
    expect(() => planSecretWrites({ key: { $secret: true } }, { other: { $secret: true, hint: "…1", setAt: NOW } }, NOW)).toThrow(
      "No secret is stored at 'key'. Write { \"$secret\": \"<value>\" } to set one.",
    );
    expect(() => planSecretWrites({ key: { $secret: { iv: "x", ct: "y" } } }, null, NOW)).toThrow(
      "Invalid $secret at 'key': write { \"$secret\": \"<value>\" } (a string).",
    );
    expect(() => planSecretWrites({ key: { $secret: "" } }, null, NOW)).toThrow("$secret at 'key' must be 1..16384 bytes.");
  });

  it("gives short secrets no hint", () => {
    expect(planSecretWrites({ pin: { $secret: "4242" } }, null, NOW).data).toEqual({ pin: { $secret: true, hint: "…", setAt: NOW } });
  });

  it("rejects secrets under keys that would make field paths ambiguous", () => {
    expect(() => planSecretWrites({ "a.b": { $secret: "abcdefghijkl" } }, null, NOW)).toThrow(
      "$secret at 'a.b' is under key 'a.b'; keys on the path to a secret must be non-empty and cannot contain '.', '[' or ']'.",
    );
    expect(() => planSecretWrites({ "x[0]": { y: { $secret: "abcdefghijkl" } } }, null, NOW)).toThrow("under key 'x[0]'");
    expect(() => planSecretWrites({ "": { key: { $secret: "abcdefghijkl" } }, key: { $secret: "mnopqrstuvwx" } }, null, NOW)).toThrow(
      "under key ''",
    );
  });

  it("never follows field paths into object prototypes", () => {
    const data: Record<string, unknown> = {};
    expect(() => setAtFieldPath(data, "__proto__.polluted", 1)).toThrow("Invalid field path '__proto__.polluted'.");
    expect(() => setAtFieldPath(data, "constructor.prototype.x", 1)).toThrow("Invalid field path");
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(getAtFieldPath({ a: {} }, "a.toString")).toBeUndefined();
    setAtFieldPath(data, "auth.clientSecret", "v");
    expect(data).toEqual({ auth: { clientSecret: "v" } });
  });

  it("collects and strips secret markers", () => {
    const data = { a: { $secret: true, hint: "…1", setAt: NOW }, b: [{ c: { $secret: true, hint: "…2", setAt: NOW } }], d: 1 };
    expect([...collectSecretRefs(data).keys()]).toEqual(["a", "b[0].c"]);
    expect(stripSecrets(data)).toEqual({ a: null, b: [{ c: null }], d: 1 });
  });
});

describe("$secret encryption", () => {
  it("round-trips, and fails when moved to another field or database", async () => {
    const key = await deriveSecretsKey("master", "tnt_1", "db_1");
    const aad = secretFieldAad("flamingo:apis/gh", "auth.clientSecret");
    const sealed = await encryptSecret(key, aad, "s3cret");
    expect(await decryptSecret(key, aad, sealed)).toBe("s3cret");
    await expect(decryptSecret(key, secretFieldAad("flamingo:apis/gh", "auth.other"), sealed)).rejects.toThrow();
    const otherDbKey = await deriveSecretsKey("master", "tnt_1", "db_2");
    await expect(decryptSecret(otherDbKey, aad, sealed)).rejects.toThrow();
  });
});

describe("invoke rules", () => {
  const auth = (uid: string | null): AuthContext => ({
    tenantId: "tnt_1",
    principalType: uid ? "user" : "anonymous",
    uid,
    issuer: null,
    member: uid ? { id: "mem_1", roles: ["member"], dbGrants: ["*"] } : null,
    dbRoles: [],
    agent: null,
    session: null,
    claims: {},
    scopes: [],
  });
  const api: RulesDocument = {
    id: "gh",
    path: "flamingo:apis/gh",
    data: { hosts: ["api.github.com"] },
    ownerId: null,
    sessionId: null,
    version: 1,
  };
  const noDocs = { get: () => null };
  const compiled = (source: string) => {
    const result = compileRules(source);
    if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
    return result.rules;
  };

  it("is granted only by `allow invoke`, not by read or write", () => {
    const readWrite = new DatabaseRules(compiled("match /{document=**} {\n  allow read, write: if true;\n}\n"), noDocs);
    expect(readWrite.authorize({ method: "invoke", path: api.path, auth: auth("usr_1"), resource: api }).allowed).toBe(false);

    const invoke = new DatabaseRules(
      compiled("match /flamingo:apis/{api} {\n  allow invoke: if request.auth != null;\n}\n"),
      noDocs,
    );
    expect(invoke.authorize({ method: "invoke", path: api.path, auth: auth("usr_1"), resource: api }).allowed).toBe(true);
    expect(invoke.authorize({ method: "invoke", path: api.path, auth: auth(null), resource: api }).allowed).toBe(false);
  });
});
