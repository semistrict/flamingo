import { describe, expect, it } from "vitest";
import { FlamingoError } from "@flamingo/protocol";
import { AwsKmsKeyProvider } from "./aws-kms.ts";
import { fromBase64, toBase64 } from "./encoding.ts";
import { DATA_KEY_BYTES, DataKey, generateDataKey, keyEncryptionContext, PlatformKeyProvider, type KeyBindingContext } from "./keys.ts";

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
    expect(a.subkeyBytes("secrets")).not.toEqual(a.subkeyBytes("records"));
    expect(a.subkeyBytes("records")).not.toEqual(a.subkeyBytes("index"));
    expect(a.subkeyBytes("secrets")).not.toEqual(elsewhere.subkeyBytes("secrets"));
    expect(a.subkeyBytes("secrets")).not.toEqual(dataKey);
  });

  it("gives synchronous raw bytes and a Web Crypto key for the same subkey", async () => {
    const key = await DataKey.derive(generateDataKey(), CTX);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await key.cryptoKey("records"), new TextEncoder().encode("hi"));
    const raw = await crypto.subtle.importKey("raw", key.subkeyBytes("records"), "AES-GCM", false, ["decrypt"]);
    expect(new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv }, raw, ct))).toBe("hi");
    // Callers get copies: changing one does not change the key.
    key.subkeyBytes("records").fill(0);
    expect(key.subkeyBytes("records")).not.toEqual(new Uint8Array(DATA_KEY_BYTES));
  });
});

/** A fake STS + KMS: KMS "encrypts" by prefixing the context, and checks it on decrypt. */
function fakeAws(opts: { kmsError?: { status: number; type: string }; stsError?: { status: number; code: string } } = {}) {
  const calls: Array<{ url: string; target: string | null; body: string; auth: string | null; token: string | null }> = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    const body = await req.text();
    calls.push({
      url: req.url,
      target: req.headers.get("X-Amz-Target"),
      body,
      auth: req.headers.get("Authorization"),
      token: req.headers.get("X-Amz-Security-Token"),
    });
    if (req.url.startsWith("https://sts.")) {
      if (opts.stsError) {
        return new Response(
          `<ErrorResponse><Error><Type>Sender</Type><Code>${opts.stsError.code}</Code><Message>nope</Message></Error></ErrorResponse>`,
          { status: opts.stsError.status },
        );
      }
      return new Response(
        `<AssumeRoleWithWebIdentityResponse><AssumeRoleWithWebIdentityResult><Credentials>
          <SessionToken>session-token</SessionToken><SecretAccessKey>secret</SecretAccessKey>
          <Expiration>${new Date(Date.now() + 900_000).toISOString()}</Expiration><AccessKeyId>ASIATEST</AccessKeyId>
        </Credentials></AssumeRoleWithWebIdentityResult></AssumeRoleWithWebIdentityResponse>`,
      );
    }
    if (opts.kmsError) return Response.json({ __type: opts.kmsError.type, message: "denied" }, { status: opts.kmsError.status });
    const json = JSON.parse(body) as { Plaintext?: string; CiphertextBlob?: string; EncryptionContext: Record<string, string> };
    const prefix = JSON.stringify(json.EncryptionContext);
    if (req.headers.get("X-Amz-Target") === "TrentService.Encrypt") {
      return Response.json({ CiphertextBlob: toBase64(new TextEncoder().encode(`${prefix}|${json.Plaintext}`)) });
    }
    const blob = new TextDecoder().decode(fromBase64(json.CiphertextBlob!));
    if (!blob.startsWith(`${prefix}|`)) return Response.json({ __type: "InvalidCiphertextException" }, { status: 400 });
    return Response.json({ Plaintext: blob.slice(prefix.length + 1) });
  }) as typeof fetch;
  return { calls, fetchFn };
}

const KEY_ARN = "arn:aws:kms:eu-west-1:111122223333:key/1234abcd-12ab-34cd-56ef-1234567890ab";
const ROLE_ARN = "arn:aws:iam::111122223333:role/flamingo";

function kmsProvider(fetchFn: typeof fetch) {
  return new AwsKmsKeyProvider(
    { keyArn: KEY_ARN, roleArn: ROLE_ARN, region: "eu-west-1" },
    { webIdentityToken: async () => "oidc-token", sessionName: "flamingo-org_1", fetch: fetchFn },
  );
}

describe("aws-kms key provider", () => {
  it("assumes the role once and wraps through KMS with the binding context", async () => {
    const aws = fakeAws();
    const provider = kmsProvider(aws.fetchFn);
    const dataKey = generateDataKey();
    const wrapped = await provider.wrap(dataKey, CTX);
    expect(await provider.unwrap(wrapped, CTX)).toEqual(dataKey);

    const [sts, encrypt, decrypt] = aws.calls;
    expect(aws.calls).toHaveLength(3);
    expect(sts!.url).toBe("https://sts.eu-west-1.amazonaws.com/");
    const form = new URLSearchParams(sts!.body);
    expect(Object.fromEntries(form)).toMatchObject({
      Action: "AssumeRoleWithWebIdentity",
      Version: "2011-06-15",
      RoleArn: ROLE_ARN,
      RoleSessionName: "flamingo-org_1",
      WebIdentityToken: "oidc-token",
      DurationSeconds: "900",
    });
    expect(encrypt!.url).toBe("https://kms.eu-west-1.amazonaws.com/");
    expect(encrypt!.target).toBe("TrentService.Encrypt");
    expect(decrypt!.target).toBe("TrentService.Decrypt");
    expect(encrypt!.auth).toMatch(/^AWS4-HMAC-SHA256 Credential=ASIATEST\/\d{8}\/eu-west-1\/kms\/aws4_request/);
    expect(encrypt!.token).toBe("session-token");
    expect(JSON.parse(encrypt!.body)).toMatchObject({ KeyId: KEY_ARN, EncryptionContext: keyEncryptionContext(CTX) });
  });

  it("refuses to unwrap under another binding context", async () => {
    const provider = kmsProvider(fakeAws().fetchFn);
    const wrapped = await provider.wrap(generateDataKey(), CTX);
    const err = await rejection(provider.unwrap(wrapped, { ...CTX, databaseId: "db_2" }));
    expect(err.code).toBe("ENCRYPTION_KEY_ACCESS_DENIED");
  });

  it("maps refusals to ENCRYPTION_KEY_ACCESS_DENIED and outages to ENCRYPTION_KEY_UNAVAILABLE", async () => {
    const cases: Array<[Parameters<typeof fakeAws>[0], string, boolean]> = [
      [{ kmsError: { status: 400, type: "AccessDeniedException" } }, "ENCRYPTION_KEY_ACCESS_DENIED", false],
      [{ kmsError: { status: 400, type: "DisabledException" } }, "ENCRYPTION_KEY_ACCESS_DENIED", false],
      [{ kmsError: { status: 400, type: "com.amazonaws.kms#KMSInvalidStateException" } }, "ENCRYPTION_KEY_ACCESS_DENIED", false],
      [{ kmsError: { status: 400, type: "NotFoundException" } }, "ENCRYPTION_KEY_ACCESS_DENIED", false],
      [{ stsError: { status: 403, code: "AccessDenied" } }, "ENCRYPTION_KEY_ACCESS_DENIED", false],
      [{ stsError: { status: 400, code: "InvalidIdentityToken" } }, "ENCRYPTION_KEY_ACCESS_DENIED", false],
      [{ kmsError: { status: 400, type: "ThrottlingException" } }, "ENCRYPTION_KEY_UNAVAILABLE", true],
      [{ kmsError: { status: 500, type: "KMSInternalException" } }, "ENCRYPTION_KEY_UNAVAILABLE", true],
      [{ kmsError: { status: 503, type: "ServiceUnavailable" } }, "ENCRYPTION_KEY_UNAVAILABLE", true],
      [{ stsError: { status: 400, code: "IDPCommunicationError" } }, "ENCRYPTION_KEY_UNAVAILABLE", true],
    ];
    for (const [opts, code, retryable] of cases) {
      const err = await rejection(kmsProvider(fakeAws(opts).fetchFn).wrap(generateDataKey(), CTX));
      expect({ case: opts, code: err.code, retryable: err.retryable, details: err.details }).toEqual({
        case: opts,
        code,
        retryable,
        details: { provider: "aws-kms", keyRef: KEY_ARN },
      });
    }
    const unreachable = await rejection(
      kmsProvider((async () => {
        throw new TypeError("network down");
      }) as typeof fetch).wrap(generateDataKey(), CTX),
    );
    expect(unreachable.code).toBe("ENCRYPTION_KEY_UNAVAILABLE");
  });

  it("gets new credentials once when KMS says the old ones are no longer valid", async () => {
    const aws = fakeAws();
    let expired = true;
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      if (req.url.startsWith("https://kms.") && expired) {
        expired = false;
        return Response.json({ __type: "ExpiredTokenException", message: "expired" }, { status: 400 });
      }
      return aws.fetchFn(req);
    }) as typeof fetch;
    await kmsProvider(fetchFn).wrap(generateDataKey(), CTX);
    expect(aws.calls.filter((c) => c.url.startsWith("https://sts.")).length).toBe(2);
  });
});
