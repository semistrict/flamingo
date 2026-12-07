import { createLocalJWKSet, jwtVerify, type JSONWebKeySet } from "jose";

/**
 * A stand-in for AWS STS and KMS, following their public API documentation:
 * - STS `AssumeRoleWithWebIdentity` (query protocol, XML responses): verifies the web identity
 *   token against the issuer's OpenID discovery document and JWKS (fetched from the issuer, as AWS
 *   fetches them from Flamingo) and the role's trust (issuer, `sub`, `aud`).
 * - KMS `Encrypt` / `Decrypt` (JSON 1.1 protocol, `X-Amz-Target: TrentService.*`): real AES-GCM
 *   under a per-key secret, with the encryption context as additional authenticated data.
 *
 * Runtime-agnostic (Web APIs only): the Worker unit tests route the Worker's own `fetch` to it
 * in-process ({@link FakeAws.install}); the end-to-end tests serve it over HTTP to the built Worker.
 * Tests change a key's or role's state (revoked, disabled, outage) to see how Flamingo reacts.
 */

export interface FakeRole {
  issuer: string;
  subject: string;
  audience: string;
}

export type FakeKeyState = "enabled" | "disabled" | "pending-deletion" | "access-revoked";

export interface FakeAwsOptions {
  /** Fetch a document the issuer publishes (its OpenID discovery document, its JWKS). */
  fetchIssuer(url: string): Promise<Response>;
}

interface FakeKey {
  secret: CryptoKey;
  state: FakeKeyState;
}

/** The AWS service a host name belongs to (`sts.<region>.amazonaws.com`, `kms.<region>.amazonaws.com`), if any. */
export function awsServiceOf(hostname: string): "sts" | "kms" | null {
  const m = /^(sts|kms)\.[a-z0-9-]+\.amazonaws\.com(\.cn)?$/.exec(hostname);
  return m ? (m[1] as "sts" | "kms") : null;
}

function stsError(status: number, code: string, message: string): Response {
  return new Response(
    `<ErrorResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><Error><Type>Sender</Type><Code>${code}</Code><Message>${message}</Message></Error><RequestId>r</RequestId></ErrorResponse>`,
    { status, headers: { "Content-Type": "text/xml" } },
  );
}

function kmsError(status: number, type: string, message: string): Response {
  return Response.json({ __type: type, message }, { status, headers: { "Content-Type": "application/x-amz-json-1.1" } });
}

function b64(bytes: Uint8Array): string {
  let bin = "";
  for (const byte of bytes) bin += String.fromCharCode(byte);
  return btoa(bin);
}

function unb64(text: string): Uint8Array<ArrayBuffer> {
  const bin = atob(text);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function canonicalContext(ctx: Record<string, string> | undefined): Uint8Array<ArrayBuffer> {
  const sorted = Object.entries(ctx ?? {}).sort(([a], [b]) => (a < b ? -1 : 1));
  const text = new TextEncoder().encode(JSON.stringify(sorted));
  const out = new Uint8Array(new ArrayBuffer(text.length));
  out.set(text);
  return out;
}

export class FakeAws {
  readonly roles = new Map<string, FakeRole>();
  readonly keys = new Map<string, FakeKey>();
  /** Every STS and KMS operation received, in order (e.g. `sts:AssumeRoleWithWebIdentity`, `kms:Decrypt`). */
  readonly calls: Array<{ operation: string; keyArn?: string; encryptionContext?: Record<string, string> }> = [];
  /** Answer every request with 503 ServiceUnavailable (a regional outage). */
  outage = false;
  /** Credentials STS issued (access key id -> session token). */
  readonly #sessions = new Map<string, string>();
  readonly #options: FakeAwsOptions;

  constructor(options: FakeAwsOptions) {
    this.#options = options;
  }

  async addKey(keyArn: string): Promise<void> {
    const secret = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    this.keys.set(keyArn, { secret, state: "enabled" });
  }

  setKeyState(keyArn: string, state: FakeKeyState): void {
    this.keys.get(keyArn)!.state = state;
  }

  /** Answer a request to STS or KMS (by its host name); `null` for any other host. */
  handle(request: Request): Promise<Response> | null {
    const service = awsServiceOf(new URL(request.url).hostname);
    if (service === "sts") return this.#sts(request);
    if (service === "kms") return this.#kms(request);
    return null;
  }

  /** Route STS and KMS requests made through this runtime's global `fetch` here; returns the restore function. */
  install(): () => void {
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      return this.handle(request) ?? original(request);
    }) as typeof fetch;
    return () => {
      globalThis.fetch = original;
    };
  }

  async #sts(request: Request): Promise<Response> {
    const form = new URLSearchParams(await request.text());
    this.calls.push({ operation: `sts:${form.get("Action")}` });
    if (this.outage) return stsError(503, "ServiceUnavailable", "Service is unavailable.");
    if (form.get("Action") !== "AssumeRoleWithWebIdentity" || form.get("Version") !== "2011-06-15") {
      return stsError(400, "InvalidAction", "Unsupported action.");
    }
    const roleArn = form.get("RoleArn") ?? "";
    const sessionName = form.get("RoleSessionName") ?? "";
    if (!/^[\w+=,.@-]{2,64}$/.test(sessionName)) return stsError(400, "ValidationError", "Invalid RoleSessionName.");
    const role = this.roles.get(roleArn);
    const token = form.get("WebIdentityToken") ?? "";
    if (!role) return stsError(403, "AccessDenied", `Not authorized to perform sts:AssumeRoleWithWebIdentity on ${roleArn}`);
    try {
      // AWS fetches the issuer's discovery document and JWKS over HTTPS.
      const discovery = (await (await this.#options.fetchIssuer(`${role.issuer}/.well-known/openid-configuration`)).json()) as {
        issuer: string;
        jwks_uri: string;
      };
      if (discovery.issuer !== role.issuer) return stsError(400, "InvalidIdentityToken", "Issuer mismatch.");
      const jwks = (await (await this.#options.fetchIssuer(discovery.jwks_uri)).json()) as JSONWebKeySet;
      const { payload } = await jwtVerify(token, createLocalJWKSet(jwks), {
        issuer: role.issuer,
        audience: role.audience,
        algorithms: ["RS256"],
      });
      if (payload.sub !== role.subject) {
        return stsError(403, "AccessDenied", `Not authorized to perform sts:AssumeRoleWithWebIdentity (sub ${payload.sub}).`);
      }
    } catch (err) {
      return stsError(400, "InvalidIdentityToken", `Couldn't verify the token: ${(err as Error).message}`);
    }
    const accessKeyId = `ASIA${crypto.randomUUID().replace(/-/g, "").slice(0, 16).toUpperCase()}`;
    const sessionToken = crypto.randomUUID();
    this.#sessions.set(accessKeyId, sessionToken);
    return new Response(
      `<AssumeRoleWithWebIdentityResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/">
  <AssumeRoleWithWebIdentityResult>
    <SubjectFromWebIdentityToken>${role.subject}</SubjectFromWebIdentityToken>
    <Audience>${role.audience}</Audience>
    <AssumedRoleUser><Arn>${roleArn}/${sessionName}</Arn><AssumedRoleId>AROA:${sessionName}</AssumedRoleId></AssumedRoleUser>
    <Credentials>
      <SessionToken>${sessionToken}</SessionToken>
      <SecretAccessKey>fake-secret</SecretAccessKey>
      <Expiration>${new Date(Date.now() + 15 * 60_000).toISOString()}</Expiration>
      <AccessKeyId>${accessKeyId}</AccessKeyId>
    </Credentials>
    <Provider>${role.issuer}</Provider>
  </AssumeRoleWithWebIdentityResult>
  <ResponseMetadata><RequestId>r</RequestId></ResponseMetadata>
</AssumeRoleWithWebIdentityResponse>`,
      { headers: { "Content-Type": "text/xml" } },
    );
  }

  async #kms(request: Request): Promise<Response> {
    const target = request.headers.get("X-Amz-Target") ?? "";
    const body = (await request.json()) as {
      KeyId?: string;
      Plaintext?: string;
      CiphertextBlob?: string;
      EncryptionContext?: Record<string, string>;
    };
    const operation = target.replace(/^TrentService\./, "");
    this.calls.push({ operation: `kms:${operation}`, keyArn: body.KeyId, encryptionContext: body.EncryptionContext });
    if (this.outage) return kmsError(503, "ServiceUnavailable", "Service is unavailable.");
    if (request.headers.get("Content-Type") !== "application/x-amz-json-1.1") {
      return kmsError(400, "SerializationException", "Wrong content type.");
    }
    // Signed with temporary credentials STS issued (SigV4 + session token).
    const accessKeyId = /Credential=([A-Z0-9]+)\//.exec(request.headers.get("Authorization") ?? "")?.[1];
    if (!accessKeyId || this.#sessions.get(accessKeyId) !== request.headers.get("X-Amz-Security-Token")) {
      return kmsError(400, "UnrecognizedClientException", "The security token included in the request is invalid.");
    }
    const key = body.KeyId ? this.keys.get(body.KeyId) : undefined;
    if (!key) return kmsError(400, "NotFoundException", `Key '${body.KeyId}' does not exist`);
    if (key.state === "access-revoked") {
      return kmsError(400, "AccessDeniedException", `User is not authorized to perform: kms:${operation} on resource: ${body.KeyId}`);
    }
    if (key.state === "disabled") return kmsError(400, "DisabledException", `${body.KeyId} is disabled.`);
    if (key.state === "pending-deletion") return kmsError(400, "KMSInvalidStateException", `${body.KeyId} is pending deletion.`);
    const aad = canonicalContext(body.EncryptionContext);
    if (operation === "Encrypt") {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad }, key.secret, unb64(body.Plaintext!)));
      const blob = new Uint8Array(iv.length + ct.length);
      blob.set(iv);
      blob.set(ct, iv.length);
      return Response.json({ CiphertextBlob: b64(blob), KeyId: body.KeyId, EncryptionAlgorithm: "SYMMETRIC_DEFAULT" });
    }
    if (operation === "Decrypt") {
      const blob = unb64(body.CiphertextBlob!);
      try {
        const pt = new Uint8Array(
          await crypto.subtle.decrypt({ name: "AES-GCM", iv: blob.slice(0, 12), additionalData: aad }, key.secret, blob.slice(12)),
        );
        return Response.json({ Plaintext: b64(pt), KeyId: body.KeyId, EncryptionAlgorithm: "SYMMETRIC_DEFAULT" });
      } catch {
        return kmsError(400, "InvalidCiphertextException", "");
      }
    }
    return kmsError(400, "UnknownOperationException", target);
  }
}
