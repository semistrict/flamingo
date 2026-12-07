import { describe, expect, it } from "vitest";
import { FlamingoError } from "@flamingo/protocol";
import { DATA_KEY_BYTES, DataKey, generateDataKey, PlatformKeyProvider, type KeyBindingContext } from "./keys.ts";

const CTX: KeyBindingContext = { orgId: "org_1", databaseId: "db_1", keyId: "key_1" };

async function rejection(promise: Promise<unknown>): Promise<FlamingoError> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof FlamingoError) return err;
    throw err;
  }
  throw new Error("expected a rejection");
}

describe("platform key provider", () => {
  it("wraps and unwraps a data key", async () => {
    const provider = new PlatformKeyProvider("master", "org_1");
    const dataKey = generateDataKey();
    const wrapped = await provider.wrap(dataKey, CTX);
    expect(wrapped).not.toEqual(dataKey);
    expect(await provider.unwrap(wrapped, CTX)).toEqual(dataKey);
  });

  it("binds the wrapped key to its organization, database and key id", async () => {
    const provider = new PlatformKeyProvider("master", "org_1");
    const wrapped = await provider.wrap(generateDataKey(), CTX);
    for (const other of [{ ...CTX, databaseId: "db_2" }, { ...CTX, keyId: "key_2" }]) {
      expect((await rejection(provider.unwrap(wrapped, other))).code).toBe("INTERNAL_ERROR");
    }
    // Another organization's provider (another key-encryption key) cannot unwrap it either.
    const otherOrg = new PlatformKeyProvider("master", "org_2");
    expect((await rejection(otherOrg.unwrap(wrapped, { ...CTX, orgId: "org_2" }))).code).toBe("INTERNAL_ERROR");
    expect((await rejection(otherOrg.unwrap(wrapped, CTX))).retryable).toBe(false);
    // Nor can a deployment with another master secret.
    await expect(new PlatformKeyProvider("other", "org_1").unwrap(wrapped, CTX)).rejects.toThrow();
  });
});

describe("data key subkeys", () => {
  it("derives one distinct, stable subkey per purpose and binding context", async () => {
    const dataKey = generateDataKey();
    const a = await DataKey.derive(dataKey, CTX);
    const again = await DataKey.derive(dataKey, CTX);
    const elsewhere = await DataKey.derive(dataKey, { ...CTX, databaseId: "db_2" });
    expect(a.subkeyBytes("secrets")).toHaveLength(DATA_KEY_BYTES);
    expect(a.subkeyBytes("secrets")).toEqual(again.subkeyBytes("secrets"));
    expect(a.subkeyBytes("secrets")).not.toEqual(a.subkeyBytes("assets"));
    expect(a.subkeyBytes("secrets")).not.toEqual(elsewhere.subkeyBytes("secrets"));
    expect(a.subkeyBytes("secrets")).not.toEqual(dataKey);
  });

  it("gives synchronous raw bytes and a Web Crypto key for the same subkey", async () => {
    const key = await DataKey.derive(generateDataKey(), CTX);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await key.cryptoKey("secrets"), new TextEncoder().encode("hi"));
    const raw = await crypto.subtle.importKey("raw", key.subkeyBytes("secrets"), "AES-GCM", false, ["decrypt"]);
    expect(new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv }, raw, ct))).toBe("hi");
    // Callers get copies: changing one does not change the key.
    key.subkeyBytes("secrets").fill(0);
    expect(key.subkeyBytes("secrets")).not.toEqual(new Uint8Array(DATA_KEY_BYTES));
  });
});
