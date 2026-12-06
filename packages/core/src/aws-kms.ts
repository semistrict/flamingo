import { AwsClient } from "aws4fetch";
import { FlamingoError, parseAwsKmsKeyArn } from "@flamingo/protocol";
import { fromBase64, toBase64 } from "./encoding.ts";
import {
  keyAccessDenied,
  keyEncryptionContext,
  keyUnavailable,
  type KeyBindingContext,
  type KeyProvider,
} from "./keys.ts";

/**
 * The `aws-kms` key provider: the customer's own KMS key wraps data keys (`Encrypt` / `Decrypt`,
 * with the binding context as KMS encryption context). Flamingo holds no AWS credential: it
 * presents a short-lived OIDC token for the organization to STS (`AssumeRoleWithWebIdentity`)
 * and signs KMS calls (SigV4, `aws4fetch`) with the temporary credentials it gets back.
 */

export interface AwsKmsKeyConfig {
  keyArn: string;
  roleArn: string;
  /** The key's region (STS is called in the same region). */
  region: string;
}

export interface AwsKmsDeps {
  /** A fresh OIDC token for the organization (`sub` = `org:<orgId>`, `aud` = the configured audience). */
  webIdentityToken(): Promise<string>;
  /** Shows in the customer's CloudTrail as the role session name (`[\w+=,.@-]{2,64}`). */
  sessionName: string;
  fetch?: typeof fetch;
  now?: () => number;
}

/** How long a request to STS or KMS may take before it counts as an outage. */
export const AWS_REQUEST_TIMEOUT_MS = 10_000;
/** Ask STS for the shortest session it grants, so a revoked trust policy takes effect sooner. */
export const AWS_SESSION_SECONDS = 900;
/** Get new temporary credentials this long before the current ones expire. */
const CREDENTIAL_REFRESH_MARGIN_MS = 60_000;

/**
 * AWS error codes for transient trouble (throttling, timeouts, outages): retryable. Every other
 * failure AWS reports (AccessDenied[Exception], DisabledException, KMSInvalidStateException for a
 * key pending deletion, NotFoundException, InvalidIdentityToken, IDPRejectedClaim, ...) means the
 * customer's key or role refuses Flamingo, which retrying cannot fix.
 */
const UNAVAILABLE_CODES = new Set([
  "ThrottlingException",
  "Throttling",
  "LimitExceededException",
  "KeyUnavailableException",
  "DependencyTimeoutException",
  "KMSInternalException",
  "InternalFailure",
  "ServiceUnavailable",
  "RequestTimeoutException",
  "IDPCommunicationError",
  // STS rejecting the web identity token as expired (clock skew: a new token is minted per call),
  // or KMS rejecting credentials that expired again right after they were renewed.
  "ExpiredTokenException",
]);

/** Codes that mean the temporary credentials are no longer good: get new ones and try once more. */
const STALE_CREDENTIAL_CODES = new Set(["ExpiredTokenException", "UnrecognizedClientException", "InvalidSignatureException"]);

interface TemporaryCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
  expiresAt: number;
}

class AwsCallError extends Error {
  readonly service: "sts" | "kms";
  readonly status: number;
  readonly code: string;

  constructor(service: "sts" | "kms", status: number, code: string, message: string) {
    super(message);
    this.service = service;
    this.status = status;
    this.code = code;
  }
}

export class AwsKmsKeyProvider implements KeyProvider {
  readonly provider = "aws-kms" as const;
  readonly keyRef: string;
  readonly #config: AwsKmsKeyConfig;
  readonly #deps: AwsKmsDeps;
  readonly #endpointSuffix: string;
  #credentials: TemporaryCredentials | null = null;
  #pendingCredentials: Promise<TemporaryCredentials> | null = null;

  constructor(config: AwsKmsKeyConfig, deps: AwsKmsDeps) {
    const key = parseAwsKmsKeyArn(config.keyArn);
    if (!key) throw new FlamingoError("INVALID_QUERY", `'${config.keyArn}' is not a KMS key ARN.`);
    this.keyRef = config.keyArn;
    this.#config = config;
    this.#deps = deps;
    this.#endpointSuffix = key.partition === "aws-cn" ? "amazonaws.com.cn" : "amazonaws.com";
  }

  async wrap(dataKey: Uint8Array, ctx: KeyBindingContext): Promise<Uint8Array> {
    const res = await this.#kms<{ CiphertextBlob?: string }>("Encrypt", {
      KeyId: this.keyRef,
      Plaintext: toBase64(dataKey),
      EncryptionContext: keyEncryptionContext(ctx),
    });
    if (!res.CiphertextBlob) throw keyUnavailable(this.provider, this.keyRef, "KMS Encrypt returned no ciphertext.");
    return fromBase64(res.CiphertextBlob);
  }

  async unwrap(wrapped: Uint8Array, ctx: KeyBindingContext): Promise<Uint8Array> {
    const res = await this.#kms<{ Plaintext?: string }>("Decrypt", {
      KeyId: this.keyRef,
      CiphertextBlob: toBase64(wrapped),
      EncryptionContext: keyEncryptionContext(ctx),
    });
    if (!res.Plaintext) throw keyUnavailable(this.provider, this.keyRef, "KMS Decrypt returned no plaintext.");
    return fromBase64(res.Plaintext);
  }

  /** Call a KMS operation (JSON 1.1 protocol), mapping failures to Flamingo's encryption key errors. */
  async #kms<T>(operation: "Encrypt" | "Decrypt", body: Record<string, unknown>): Promise<T> {
    try {
      for (let attempt = 0; ; attempt++) {
        const creds = await this.#temporaryCredentials();
        const aws = new AwsClient({
          accessKeyId: creds.accessKeyId,
          secretAccessKey: creds.secretAccessKey,
          sessionToken: creds.sessionToken,
          service: "kms",
          region: this.#config.region,
        });
        const request = await aws.sign(`https://kms.${this.#config.region}.${this.#endpointSuffix}/`, {
          method: "POST",
          headers: {
            "Content-Type": "application/x-amz-json-1.1",
            "X-Amz-Target": `TrentService.${operation}`,
          },
          body: JSON.stringify(body),
        });
        const response = await this.#fetch(request);
        if (response.ok) return (await response.json()) as T;
        const error = await kmsError(response);
        if (attempt === 0 && STALE_CREDENTIAL_CODES.has(error.code)) {
          this.#credentials = null;
          continue;
        }
        throw error;
      }
    } catch (err) {
      throw this.#toFlamingoError(err, `KMS ${operation}`);
    }
  }

  #temporaryCredentials(): Promise<TemporaryCredentials> {
    const now = this.#now();
    if (this.#credentials && this.#credentials.expiresAt - CREDENTIAL_REFRESH_MARGIN_MS > now) {
      return Promise.resolve(this.#credentials);
    }
    this.#pendingCredentials ??= this.#assumeRole()
      .then((creds) => (this.#credentials = creds))
      .finally(() => (this.#pendingCredentials = null));
    return this.#pendingCredentials;
  }

  /** STS `AssumeRoleWithWebIdentity` (query protocol; the request itself is unsigned). */
  async #assumeRole(): Promise<TemporaryCredentials> {
    const form = new URLSearchParams({
      Action: "AssumeRoleWithWebIdentity",
      Version: "2011-06-15",
      RoleArn: this.#config.roleArn,
      RoleSessionName: this.#deps.sessionName,
      WebIdentityToken: await this.#deps.webIdentityToken(),
      DurationSeconds: String(AWS_SESSION_SECONDS),
    });
    const response = await this.#fetch(
      new Request(`https://sts.${this.#config.region}.${this.#endpointSuffix}/`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded; charset=utf-8", Accept: "application/xml" },
        body: form.toString(),
      }),
    );
    const xml = await response.text();
    if (!response.ok) {
      throw new AwsCallError(
        "sts",
        response.status,
        xmlElement(xml, "Code") ?? `HTTP${response.status}`,
        xmlElement(xml, "Message") ?? response.statusText,
      );
    }
    const accessKeyId = xmlElement(xml, "AccessKeyId");
    const secretAccessKey = xmlElement(xml, "SecretAccessKey");
    const sessionToken = xmlElement(xml, "SessionToken");
    const expiresAt = Date.parse(xmlElement(xml, "Expiration") ?? "");
    if (!accessKeyId || !secretAccessKey || !sessionToken || !Number.isFinite(expiresAt)) {
      throw new AwsCallError("sts", 502, "InternalFailure", "STS returned no credentials.");
    }
    return { accessKeyId, secretAccessKey, sessionToken, expiresAt };
  }

  async #fetch(request: Request): Promise<Response> {
    const doFetch = this.#deps.fetch ?? fetch;
    return doFetch(request, { signal: AbortSignal.timeout(AWS_REQUEST_TIMEOUT_MS) });
  }

  #now(): number {
    return (this.#deps.now ?? Date.now)();
  }

  #toFlamingoError(err: unknown, what: string): FlamingoError {
    if (err instanceof FlamingoError) return err;
    if (err instanceof AwsCallError) {
      const step = err.service === "sts" ? `Assuming role ${this.#config.roleArn}` : what;
      const message = `${step} failed: ${err.code}: ${err.message}`;
      return UNAVAILABLE_CODES.has(err.code) || err.status >= 500
        ? keyUnavailable(this.provider, this.keyRef, message)
        : keyAccessDenied(this.provider, this.keyRef, message);
    }
    const reason = err instanceof Error ? (err.name === "TimeoutError" ? "timed out" : err.message) : String(err);
    return keyUnavailable(this.provider, this.keyRef, `${what} could not reach AWS: ${reason}`);
  }
}

/** A KMS JSON error (`{ "__type": "...", "message": "..." }`). */
async function kmsError(response: Response): Promise<AwsCallError> {
  const text = await response.text();
  let body: Record<string, unknown> = {};
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // Not JSON (e.g. a proxy's error page): fall back to the status.
  }
  const rawType = (typeof body.__type === "string" ? body.__type : null) ?? response.headers.get("x-amzn-ErrorType") ?? "";
  // `__type` may be namespace-qualified (`com.amazonaws.kms#NotFoundException`) or carry `:` suffixes.
  const code = rawType.split("#").pop()!.split(":")[0]! || `HTTP${response.status}`;
  const message = typeof body.message === "string" ? body.message : typeof body.Message === "string" ? body.Message : response.statusText;
  return new AwsCallError("kms", response.status, code, message);
}

/** The text of the first `<name>` element of an AWS query-protocol XML document. */
function xmlElement(xml: string, name: string): string | null {
  const m = new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml);
  return m ? decodeXmlEntities(m[1]!.trim()) : null;
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}
