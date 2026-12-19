import { FlamingoError } from "@flamingo/protocol";
import { sha256Hex } from "./assets.ts";
import { utf8Bytes } from "./encoding.ts";

/**
 * Pure Web Crypto AWS Signature Version 4 signer, STS `AssumeRoleWithWebIdentity` exchange,
 * SSRF-safe AWS service host validator, and IAM OIDC trust policy builder.
 *
 * Workers-safe: relies only on Web Crypto (`crypto.subtle`), `fetch`, `URL`, and `Headers` —
 * zero Node-only crypto or XML parser dependencies.
 */

/* -------------------------------------------------------------------------- */
/*  AWS Identifiers, Partitions, and Validation                               */
/* -------------------------------------------------------------------------- */

export const AWS_PARTITIONS = ["aws", "aws-cn", "aws-us-gov"] as const;
export type AwsPartition = (typeof AWS_PARTITIONS)[number];

/** Standard AWS region identifier (e.g. `us-east-1`, `eu-central-2`, `us-gov-west-1`, `cn-north-1`). */
export const AWS_REGION_PATTERN = /^[a-z]{2}(?:-[a-z]+)+-\d+$/;

/** IAM role ARN across commercial, China, and GovCloud partitions (no trailing slash). */
export const AWS_IAM_ROLE_ARN_PATTERN =
  /^arn:(aws|aws-cn|aws-us-gov):iam::(\d{12}):role\/([\w+=,.@/-]{1,512})$/;

/** AWS STS `RoleSessionName` constraint (`[\w+=,.@-]{2,64}`). */
export const AWS_ROLE_SESSION_NAME_PATTERN = /^[\w+=,.@-]{2,64}$/;

/** Valid S3 bucket name for virtual-hosted-style endpoints (3..63 chars, lowercase/digits/hyphens/dots). */
const S3_BUCKET_NAME_PATTERN = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const IPV4_PATTERN = /^\d{1,3}(?:\.\d{1,3}){3}$/;

export const DEFAULT_STS_DURATION_SECONDS = 900;
export const MIN_STS_DURATION_SECONDS = 900;
export const MAX_STS_DURATION_SECONDS = 43_200;
export const DEFAULT_AWS_REQUEST_TIMEOUT_MS = 10_000;
export const DEFAULT_AWS_OIDC_AUDIENCE = "sts.amazonaws.com";

export interface ParsedAwsIamRoleArn {
  partition: AwsPartition;
  accountId: string;
  /** Full role path and name after `role/`. */
  rolePathAndName: string;
  /** Leaf role name (after the last `/`, if any). */
  roleName: string;
}

/** Parse and validate an AWS IAM Role ARN, returning `null` if malformed. */
export function parseAwsIamRoleArn(roleArn: string): ParsedAwsIamRoleArn | null {
  const match = AWS_IAM_ROLE_ARN_PATTERN.exec(roleArn);
  if (!match) return null;
  const partition = match[1] as AwsPartition;
  const accountId = match[2]!;
  const rolePathAndName = match[3]!;
  if (
    rolePathAndName.startsWith("/") ||
    rolePathAndName.endsWith("/") ||
    rolePathAndName.includes("//")
  ) {
    return null;
  }
  const slashIdx = rolePathAndName.lastIndexOf("/");
  const roleName = slashIdx === -1 ? rolePathAndName : rolePathAndName.slice(slashIdx + 1);
  if (!roleName) return null;
  return { partition, accountId, rolePathAndName, roleName };
}

/** Infer the AWS partition for a validated region name. */
export function partitionForAwsRegion(region: string): AwsPartition {
  if (region.startsWith("cn-")) return "aws-cn";
  if (region.startsWith("us-gov-")) return "aws-us-gov";
  return "aws";
}

/** Public DNS suffix for an AWS partition (`amazonaws.com.cn` for `aws-cn`, else `amazonaws.com`). */
export function awsEndpointSuffix(partition: AwsPartition): string {
  return partition === "aws-cn" ? "amazonaws.com.cn" : "amazonaws.com";
}

function assertValidRegion(region: string): void {
  if (!AWS_REGION_PATTERN.test(region)) {
    throw new FlamingoError("INVALID_QUERY", `'${region}' is not a valid AWS region.`, {
      details: { region },
      hint: "Pass a standard AWS region such as 'us-east-1', 'eu-west-1', or 'ap-southeast-2'.",
    });
  }
}

/* -------------------------------------------------------------------------- */
/*  SSRF-Safe AWS Service Host Validation & SigV4 Target Resolution           */
/* -------------------------------------------------------------------------- */

const AWS_HOST_PATTERN =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const AWS_SERVICE_LABEL_PATTERN = /^[a-z][a-z0-9-]{0,61}[a-z0-9]$/;
const S3_LEGACY_DASH_REGION_PATTERN = /^s3(?:-fips)?-([a-z]{2}(?:-[a-z]+)+-\d+)$/;

/** Global AWS service endpoints in the commercial (`aws`) partition, signed against `us-east-1`. */
const AWS_GLOBAL_SERVICES: Readonly<Record<string, { service: string; signingRegion: string }>> = {
  iam: { service: "iam", signingRegion: "us-east-1" },
  sts: { service: "sts", signingRegion: "us-east-1" },
  ce: { service: "ce", signingRegion: "us-east-1" },
  cloudfront: { service: "cloudfront", signingRegion: "us-east-1" },
  route53: { service: "route53", signingRegion: "us-east-1" },
  waf: { service: "waf", signingRegion: "us-east-1" },
  organizations: { service: "organizations", signingRegion: "us-east-1" },
  support: { service: "support", signingRegion: "us-east-1" },
  globalaccelerator: { service: "globalaccelerator", signingRegion: "us-east-1" },
  budgets: { service: "budgets", signingRegion: "us-east-1" },
  shield: { service: "shield", signingRegion: "us-east-1" },
  chime: { service: "chime", signingRegion: "us-east-1" },
};

/** Endpoint prefix to SigV4 signing name overrides when they differ. */
const AWS_SIGNING_SERVICE_ALIASES: Readonly<Record<string, string>> = {
  email: "ses",
  "bedrock-runtime": "bedrock",
  "bedrock-agent": "bedrock",
  "bedrock-agent-runtime": "bedrock",
};

/** Known two-label AWS regional endpoint prefixes (`<subservice>.<service>.<region>`). */
const AWS_SUBSERVICE_PREFIX_ALIASES: Readonly<Record<string, string>> = {
  "api.ecr": "ecr",
  "streams.dynamodb": "dynamodb",
  "runtime.sagemaker": "sagemaker",
};

const DISALLOWED_SERVICE_LABELS = new Set(["dualstack", "fips", "compute", "elb", "s3-website"]);

export interface ValidatedAwsServiceHost {
  host: string;
  /** Service name placed in the SigV4 credential scope (e.g. `s3`, `ec2`, `logs`, `monitoring`). */
  service: string;
  /** Region placed in the SigV4 credential scope (e.g. `us-east-1` for commercial global endpoints). */
  signingRegion: string;
  /** AWS partition matching both the connection region and the validated endpoint. */
  partition: AwsPartition;
}

function isValidS3BucketName(name: string): boolean {
  return (
    S3_BUCKET_NAME_PATTERN.test(name) &&
    !name.includes("..") &&
    !name.includes(".-") &&
    !name.includes("-.") &&
    !IPV4_PATTERN.test(name)
  );
}

function rejectAwsHost(host: string, connectionRegion: string, partition: AwsPartition): never {
  throw new FlamingoError(
    "FORBIDDEN_SCOPE",
    `Host '${host}' is not a valid AWS service endpoint for partition '${partition}' (connection region '${connectionRegion}').`,
    {
      details: { host, region: connectionRegion, partition },
      hint: "Target a standard AWS service hostname (for example, 's3.us-east-1.amazonaws.com') in the same AWS partition as the connection.",
    },
  );
}

/**
 * Strictly validate that `host` is a standard AWS service endpoint in `connectionRegion`'s
 * partition and derive its SigV4 `{ service, signingRegion, partition }` signing target.
 *
 * Prevents SSRF (non-AWS domains, IP literals, ports, userinfo, cross-partition endpoints,
 * and customer-controlled EC2/ELB/S3-website hostnames). Service-level authorization is
 * enforced by the assumed AWS IAM role's policy.
 */
export function validateAwsServiceHost(
  host: string,
  connectionRegion: string,
): ValidatedAwsServiceHost {
  assertValidRegion(connectionRegion);

  const normalizedHost = host.toLowerCase();
  if (
    !normalizedHost ||
    normalizedHost.length > 253 ||
    normalizedHost !== host.trim().toLowerCase() ||
    !AWS_HOST_PATTERN.test(normalizedHost)
  ) {
    throw new FlamingoError("INVALID_QUERY", `'${host}' is not a valid AWS service hostname.`, {
      details: { host },
      hint: "Provide a bare HTTPS AWS hostname without scheme, port, or path (for example, 's3.us-east-1.amazonaws.com').",
    });
  }

  const partition = partitionForAwsRegion(connectionRegion);
  const suffix = awsEndpointSuffix(partition);
  const dotSuffix = `.${suffix}`;
  if (!normalizedHost.endsWith(dotSuffix)) {
    rejectAwsHost(normalizedHost, connectionRegion, partition);
  }

  const prefix = normalizedHost.slice(0, -dotSuffix.length);
  const labels = prefix.split(".");

  // GovCloud global IAM endpoint: iam.us-gov.amazonaws.com / iam-fips.us-gov.amazonaws.com
  if (
    partition === "aws-us-gov" &&
    labels.length === 2 &&
    labels[1] === "us-gov" &&
    (labels[0] === "iam" || labels[0] === "iam-fips")
  ) {
    return { host: normalizedHost, service: "iam", signingRegion: "us-gov-west-1", partition };
  }

  // Single-label endpoints: legacy dash S3 (`s3-<region>.amazonaws.com`) or commercial global services
  if (labels.length === 1) {
    const label = labels[0]!;
    const s3Dash = S3_LEGACY_DASH_REGION_PATTERN.exec(label);
    if (s3Dash) {
      const hostRegion = s3Dash[1]!;
      if (partitionForAwsRegion(hostRegion) !== partition) {
        rejectAwsHost(normalizedHost, connectionRegion, partition);
      }
      return { host: normalizedHost, service: "s3", signingRegion: hostRegion, partition };
    }
    if (partition === "aws") {
      if (label === "s3" || label === "s3-fips") {
        return { host: normalizedHost, service: "s3", signingRegion: connectionRegion, partition };
      }
      const baseGlobal = label.endsWith("-fips") ? label.slice(0, -"-fips".length) : label;
      const globalEntry = AWS_GLOBAL_SERVICES[baseGlobal];
      if (globalEntry) {
        return {
          host: normalizedHost,
          service: globalEntry.service,
          signingRegion: globalEntry.signingRegion,
          partition,
        };
      }
    }
    rejectAwsHost(normalizedHost, connectionRegion, partition);
  }

  const lastLabel = labels.at(-1)!;

  // Virtual-hosted S3 bucket on legacy commercial endpoint: <bucket>.s3.amazonaws.com
  if (partition === "aws" && lastLabel === "s3") {
    const bucket = labels.slice(0, -1).join(".");
    if (isValidS3BucketName(bucket)) {
      return { host: normalizedHost, service: "s3", signingRegion: connectionRegion, partition };
    }
    rejectAwsHost(normalizedHost, connectionRegion, partition);
  }

  // Virtual-hosted S3 bucket with legacy dash region: <bucket>.s3-<region>.amazonaws.com(.cn)
  const s3Dash = S3_LEGACY_DASH_REGION_PATTERN.exec(lastLabel);
  if (s3Dash) {
    const hostRegion = s3Dash[1]!;
    const bucket = labels.slice(0, -1).join(".");
    if (partitionForAwsRegion(hostRegion) === partition && isValidS3BucketName(bucket)) {
      return { host: normalizedHost, service: "s3", signingRegion: hostRegion, partition };
    }
    rejectAwsHost(normalizedHost, connectionRegion, partition);
  }

  // Remaining valid endpoints must end in a regional label matching the connection's partition
  if (!AWS_REGION_PATTERN.test(lastLabel) || partitionForAwsRegion(lastLabel) !== partition) {
    rejectAwsHost(normalizedHost, connectionRegion, partition);
  }
  const hostRegion = lastLabel;
  const serviceLabels = labels.slice(0, -1);

  // S3 dualstack (bare or virtual-hosted bucket): [bucket.]s3[-fips].dualstack.<region>
  if (
    serviceLabels.length >= 2 &&
    serviceLabels.at(-1) === "dualstack" &&
    (serviceLabels.at(-2) === "s3" || serviceLabels.at(-2) === "s3-fips")
  ) {
    if (serviceLabels.length === 2 || isValidS3BucketName(serviceLabels.slice(0, -2).join("."))) {
      return { host: normalizedHost, service: "s3", signingRegion: hostRegion, partition };
    }
    rejectAwsHost(normalizedHost, connectionRegion, partition);
  }

  // S3 regional (bare or virtual-hosted bucket): [bucket.]s3[-fips].<region>
  if (serviceLabels.at(-1) === "s3" || serviceLabels.at(-1) === "s3-fips") {
    if (serviceLabels.length === 1 || isValidS3BucketName(serviceLabels.slice(0, -1).join("."))) {
      return { host: normalizedHost, service: "s3", signingRegion: hostRegion, partition };
    }
    rejectAwsHost(normalizedHost, connectionRegion, partition);
  }

  // Known two-label regional subservice endpoints (e.g. api.ecr.<region>, streams.dynamodb.<region>)
  if (serviceLabels.length === 2) {
    const subservice = AWS_SUBSERVICE_PREFIX_ALIASES[`${serviceLabels[0]}.${serviceLabels[1]}`];
    if (subservice) {
      return { host: normalizedHost, service: subservice, signingRegion: hostRegion, partition };
    }
  }

  // Standard regional or dualstack endpoint: <service>[-fips][.dualstack].<region>
  let rawService: string | null = null;
  if (serviceLabels.length === 1) {
    rawService = serviceLabels[0]!;
  } else if (serviceLabels.length === 2 && serviceLabels[1] === "dualstack") {
    rawService = serviceLabels[0]!;
  }

  if (rawService) {
    const baseService = rawService.endsWith("-fips")
      ? rawService.slice(0, -"-fips".length)
      : rawService;
    if (
      AWS_SERVICE_LABEL_PATTERN.test(baseService) &&
      !baseService.includes("--") &&
      !DISALLOWED_SERVICE_LABELS.has(baseService) &&
      !baseService.startsWith("s3-website")
    ) {
      const service = AWS_SIGNING_SERVICE_ALIASES[baseService] ?? baseService;
      return { host: normalizedHost, service, signingRegion: hostRegion, partition };
    }
  }

  rejectAwsHost(normalizedHost, connectionRegion, partition);
}

/* -------------------------------------------------------------------------- */
/*  Pure Web Crypto AWS Signature Version 4 Signer                            */
/* -------------------------------------------------------------------------- */

export interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

export interface SignAwsRequestInput {
  method: string;
  url: string | URL;
  headers?: HeadersInit;
  body?: string | Uint8Array | ArrayBuffer | null;
  service: string;
  region: string;
  credentials: AwsCredentials;
  /** Optional timestamp override for deterministic signing; defaults to `new Date()`. */
  date?: Date;
  /**
   * When `true`, signs with `UNSIGNED-PAYLOAD` and sets `x-amz-content-sha256: UNSIGNED-PAYLOAD`.
   */
  unsignedPayload?: boolean;
  /**
   * Whether to attach and sign the `x-amz-content-sha256` header (default `true`).
   * Always forced to `true` when `unsignedPayload` is `true` or `service === "s3"`.
   */
  includeContentSha256Header?: boolean;
}

export interface SignedAwsRequest {
  /** Fresh `Headers` instance containing all signed headers plus `Authorization`. */
  headers: Headers;
  /** Computed `AWS4-HMAC-SHA256 ...` Authorization header value. */
  authorization: string;
  /** UTC ISO-8601 basic timestamp (`YYYYMMDDTHHMMSSZ`) used for signing. */
  amzDate: string;
  /** Hex SHA-256 of the body, or `"UNSIGNED-PAYLOAD"`. */
  payloadHash: string;
  /** Semicolon-delimited sorted lowercase header names covered by the signature. */
  signedHeaders: string;
  /** Credential scope (`YYYYMMDD/<region>/<service>/aws4_request`). */
  credentialScope: string;
}

const EMPTY_SHA256_HEX = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const AMZ_DATE_PATTERN = /^(\d{8})T\d{6}Z$/;

function toHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

function formatAmzDate(date: Date): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString(); // YYYY-MM-DDTHH:mm:ss.sssZ
  const dateStamp = `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}`;
  const timeStamp = `${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}`;
  return { amzDate: `${dateStamp}T${timeStamp}Z`, dateStamp };
}

/**
 * RFC 3986 percent-encoding as required by AWS SigV4:
 * leaves only unreserved characters (`A-Z`, `a-z`, `0-9`, `-`, `_`, `.`, `~`) unencoded,
 * using uppercase hex for every encoded UTF-8 byte.
 */
export function awsUriEncode(input: string, encodeSlash = true): string {
  const bytes = utf8Bytes(input);
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!;
    if (
      (b >= 0x41 && b <= 0x5a) || // A-Z
      (b >= 0x61 && b <= 0x7a) || // a-z
      (b >= 0x30 && b <= 0x39) || // 0-9
      b === 0x2d || // -
      b === 0x5f || // _
      b === 0x2e || // .
      b === 0x7e // ~
    ) {
      out += String.fromCharCode(b);
    } else if (b === 0x2f && !encodeSlash) {
      out += "/";
    } else {
      out += "%" + b.toString(16).toUpperCase().padStart(2, "0");
    }
  }
  return out;
}

function safeDecodeURIComponent(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * Canonicalize the request URI path per AWS SigV4:
 * - For S3 (`service === "s3"`): preserve path segments and slashes without normalization,
 *   single-encoding each segment.
 * - For all other services: normalize `.`/`..` and repeated slashes per RFC 3986,
 *   and URI-encode each raw wire segment once so unencoded reserved characters (such as `:`
 *   in Lambda qualifiers or ARNs) encode to `%3A` while already-percent-encoded bytes
 *   (such as `%20` or `%E1%88%B4`) encode once more (`%2520`, `%25E1%2588%25B4`).
 */
function canonicalizeUri(pathname: string, service: string): string {
  if (!pathname || pathname === "/") return "/";

  if (service === "s3") {
    return pathname
      .split("/")
      .map((segment) => awsUriEncode(safeDecodeURIComponent(segment), true))
      .join("/");
  }

  const trailingSlash = pathname.endsWith("/") || pathname.endsWith("/.") || pathname.endsWith("/..");
  const rawSegments = pathname.split("/");
  const normalized: string[] = [];
  for (const seg of rawSegments) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      normalized.pop();
    } else {
      normalized.push(awsUriEncode(seg, true));
    }
  }

  if (normalized.length === 0) return "/";
  return `/${normalized.join("/")}${trailingSlash ? "/" : ""}`;
}

/**
 * Canonicalize the query string per AWS SigV4:
 * RFC 3986 encode each parameter name and value, sort by encoded name (then encoded value)
 * in ascending code-point order, and join as `k=v&...`.
 */
function canonicalizeQuery(search: string): string {
  const raw = search.startsWith("?") ? search.slice(1) : search;
  if (!raw) return "";

  const pairs: Array<[string, string]> = [];
  for (const part of raw.split("&")) {
    if (part === "") continue;
    const eq = part.indexOf("=");
    const rawKey = eq === -1 ? part : part.slice(0, eq);
    const rawVal = eq === -1 ? "" : part.slice(eq + 1);
    const key = awsUriEncode(safeDecodeURIComponent(rawKey.replace(/\+/g, " ")), true);
    const val = awsUriEncode(safeDecodeURIComponent(rawVal.replace(/\+/g, " ")), true);
    pairs.push([key, val]);
  }

  pairs.sort((a, b) => {
    if (a[0] < b[0]) return -1;
    if (a[0] > b[0]) return 1;
    if (a[1] < b[1]) return -1;
    if (a[1] > b[1]) return 1;
    return 0;
  });

  return pairs.map(([k, v]) => `${k}=${v}`).join("&");
}

function normalizeHeaderValue(value: string): string {
  return value.trim().replace(/[ \t]+/g, " ");
}

function bodyToBytes(body: SignAwsRequestInput["body"]): Uint8Array<ArrayBuffer> | null {
  if (body === undefined || body === null) return null;
  if (typeof body === "string") return body.length === 0 ? null : utf8Bytes(body);
  if (body instanceof ArrayBuffer) {
    if (body.byteLength === 0) return null;
    const out = new Uint8Array(new ArrayBuffer(body.byteLength));
    out.set(new Uint8Array(body));
    return out;
  }
  if (body.byteLength === 0) return null;
  const out = new Uint8Array(new ArrayBuffer(body.byteLength));
  out.set(body);
  return out;
}

async function hmacSha256(
  key: Uint8Array<ArrayBuffer>,
  message: string,
): Promise<Uint8Array<ArrayBuffer>> {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    key,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", cryptoKey, utf8Bytes(message));
  return new Uint8Array(sig);
}

async function deriveSigningKey(
  secretAccessKey: string,
  dateStamp: string,
  region: string,
  service: string,
): Promise<Uint8Array<ArrayBuffer>> {
  const kDate = await hmacSha256(utf8Bytes(`AWS4${secretAccessKey}`), dateStamp);
  const kRegion = await hmacSha256(kDate, region);
  const kService = await hmacSha256(kRegion, service);
  return hmacSha256(kService, "aws4_request");
}

/**
 * Sign an HTTP request with AWS Signature Version 4 using pure Web Crypto (`SHA-256` + `HMAC-SHA256`).
 *
 * Returns a fresh `Headers` instance without mutating `input.headers`.
 */
export async function signAwsRequest(input: SignAwsRequestInput): Promise<SignedAwsRequest> {
  if (!input.credentials.accessKeyId || !input.credentials.secretAccessKey) {
    throw new FlamingoError("INVALID_QUERY", "AWS credentials require non-empty accessKeyId and secretAccessKey.");
  }
  if (!input.service || !input.region) {
    throw new FlamingoError("INVALID_QUERY", "AWS SigV4 signing requires non-empty service and region.");
  }

  const parsedUrl = input.url instanceof URL ? input.url : new URL(input.url);
  const method = input.method.toUpperCase();
  const headers = new Headers(input.headers);
  headers.delete("authorization");

  // Determine signing timestamp
  let amzDate: string;
  let dateStamp: string;
  const existingAmzDate = !input.date ? headers.get("x-amz-date")?.trim() : undefined;
  const existingMatch = existingAmzDate ? AMZ_DATE_PATTERN.exec(existingAmzDate) : null;
  if (existingMatch) {
    amzDate = existingMatch[0]!;
    dateStamp = existingMatch[1]!;
  } else {
    ({ amzDate, dateStamp } = formatAmzDate(input.date ?? new Date()));
  }

  if (!headers.has("host")) {
    headers.set("host", parsedUrl.host);
  }
  headers.set("x-amz-date", amzDate);

  if (input.credentials.sessionToken) {
    headers.set("x-amz-security-token", input.credentials.sessionToken);
  }

  // Compute payload hash
  const callerContentHash = headers.get("x-amz-content-sha256")?.trim();
  let payloadHash: string;
  if (input.unsignedPayload || callerContentHash === "UNSIGNED-PAYLOAD") {
    payloadHash = "UNSIGNED-PAYLOAD";
  } else {
    const bytes = bodyToBytes(input.body);
    payloadHash = bytes ? await sha256Hex(bytes) : EMPTY_SHA256_HEX;
  }

  const shouldSetContentHashHeader =
    input.unsignedPayload === true ||
    input.service === "s3" ||
    (input.includeContentSha256Header ?? true);

  if (shouldSetContentHashHeader) {
    headers.set("x-amz-content-sha256", payloadHash);
  }

  // Canonical headers & signed headers
  const headerEntries: Array<[string, string]> = [];
  headers.forEach((value, name) => {
    headerEntries.push([name.toLowerCase(), normalizeHeaderValue(value)]);
  });
  headerEntries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

  const canonicalHeaders = headerEntries.map(([name, val]) => `${name}:${val}\n`).join("");
  const signedHeaders = headerEntries.map(([name]) => name).join(";");

  const canonicalUri = canonicalizeUri(parsedUrl.pathname, input.service);
  const canonicalQuery = canonicalizeQuery(parsedUrl.search);

  const canonicalRequest = [
    method,
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const credentialScope = `${dateStamp}/${input.region}/${input.service}/aws4_request`;
  const canonicalRequestHash = await sha256Hex(canonicalRequest);
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    canonicalRequestHash,
  ].join("\n");

  const signingKey = await deriveSigningKey(
    input.credentials.secretAccessKey,
    dateStamp,
    input.region,
    input.service,
  );
  const signature = toHex(await hmacSha256(signingKey, stringToSign));

  const authorization =
    `AWS4-HMAC-SHA256 Credential=${input.credentials.accessKeyId}/${credentialScope}, ` +
    `SignedHeaders=${signedHeaders}, ` +
    `Signature=${signature}`;

  headers.set("authorization", authorization);

  return {
    headers,
    authorization,
    amzDate,
    payloadHash,
    signedHeaders,
    credentialScope,
  };
}

/* -------------------------------------------------------------------------- */
/*  Minimal Zero-Dependency AWS XML Extraction Helpers                        */
/* -------------------------------------------------------------------------- */

function decodeXmlEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec: string) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function extractXmlElement(xml: string, tag: string): string | null {
  const re = new RegExp(`<(?:[\\w-]+:)?${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/(?:[\\w-]+:)?${tag}>`);
  const match = re.exec(xml);
  return match ? match[1]! : null;
}

function extractXmlText(xml: string, tag: string): string | null {
  const raw = extractXmlElement(xml, tag);
  return raw === null ? null : decodeXmlEntities(raw.trim());
}

export interface ParsedStsError {
  code: string;
  message: string;
  type: string | null;
  requestId: string | null;
}

/** Parse an AWS STS XML `<ErrorResponse>` body without external XML dependencies. */
export function parseStsErrorXml(xml: string): ParsedStsError | null {
  const errorBlock = extractXmlElement(xml, "Error");
  if (!errorBlock) return null;
  const code = extractXmlText(errorBlock, "Code");
  const message = extractXmlText(errorBlock, "Message");
  if (!code && !message) return null;
  return {
    code: code ?? "UnknownError",
    message: message ?? "AWS STS rejected the request.",
    type: extractXmlText(errorBlock, "Type"),
    requestId: extractXmlText(xml, "RequestId"),
  };
}

const TRANSIENT_STS_CODES = new Set([
  "IDPCommunicationError",
  "ServiceUnavailable",
  "InternalFailure",
  "Throttling",
  "ThrottlingException",
  "RequestExpired",
  "ExpiredTokenException",
  "LimitExceededException",
]);

function stsFailureToFlamingoError(
  action: "AssumeRoleWithWebIdentity" | "GetCallerIdentity",
  region: string,
  status: number,
  bodyText: string,
): FlamingoError {
  const parsed = parseStsErrorXml(bodyText);
  const awsCode = parsed?.code ?? `HTTP_${status}`;
  const awsMessage = parsed?.message ?? (bodyText.trim().slice(0, 300) || `AWS STS returned HTTP ${status}.`);
  const isTransient = status >= 500 || status === 429 || TRANSIENT_STS_CODES.has(awsCode);

  if (isTransient) {
    return new FlamingoError("UPSTREAM_UNAVAILABLE", `AWS STS ${action} failed (${awsCode}): ${awsMessage}`, {
      retryable: true,
      details: {
        service: "sts",
        action,
        region,
        status,
        awsCode,
        awsMessage,
        ...(parsed?.requestId ? { requestId: parsed.requestId } : {}),
      },
      hint: "AWS STS reported a transient error; retry with exponential backoff.",
    });
  }

  return new FlamingoError("UNAUTHENTICATED", `AWS STS ${action} rejected (${awsCode}): ${awsMessage}`, {
    retryable: false,
    details: {
      service: "sts",
      action,
      region,
      status,
      awsCode,
      awsMessage,
      ...(parsed?.requestId ? { requestId: parsed.requestId } : {}),
    },
    hint:
      action === "AssumeRoleWithWebIdentity"
        ? "Verify the AWS IAM OIDC Identity Provider (issuer URL and audience) and the IAM role's trust policy subject/audience conditions."
        : "Verify that the assumed temporary AWS credentials are valid and have not expired.",
  });
}

/* -------------------------------------------------------------------------- */
/*  STS AssumeRoleWithWebIdentity & GetCallerIdentity Probe                   */
/* -------------------------------------------------------------------------- */

export interface AssumeRoleWithWebIdentityInput {
  roleArn: string;
  region: string;
  webIdentityToken: string;
  /** Shown in AWS CloudTrail as the assumed-role session name (`[\w+=,.@-]{2,64}`, default `"flamingo"`). */
  roleSessionName?: string;
  /** Session lifetime in seconds (`900..43200`, default `900`). */
  durationSeconds?: number;
  /** Optional `fetch` override for testing. */
  fetch?: typeof fetch;
  /** Request timeout in milliseconds (default `10_000`). */
  timeoutMs?: number;
  /** Optional STS endpoint override for local/mock testing. */
  endpointUrl?: string;
}

export interface AwsTemporaryCredentials extends AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
  /** ISO-8601 expiration timestamp returned by STS. */
  expiration: string;
  /** Expiration timestamp in epoch milliseconds. */
  expiresAtMs: number;
  /** Assumed role ARN returned by STS, if present. */
  assumedRoleArn?: string;
  /** Assumed role ID returned by STS, if present. */
  assumedRoleId?: string;
}

/**
 * Exchange a Flamingo OIDC workload identity JWT for short-lived AWS temporary credentials
 * via the regional AWS STS `AssumeRoleWithWebIdentity` API.
 */
export async function assumeRoleWithWebIdentity(
  input: AssumeRoleWithWebIdentityInput,
): Promise<AwsTemporaryCredentials> {
  const role = parseAwsIamRoleArn(input.roleArn);
  if (!role) {
    throw new FlamingoError("INVALID_QUERY", `'${input.roleArn}' is not a valid AWS IAM role ARN.`, {
      details: { roleArn: input.roleArn },
      hint: "Expected format: arn:aws:iam::<12-digit-account-id>:role/<role-name>.",
    });
  }

  assertValidRegion(input.region);

  const regionPartition = partitionForAwsRegion(input.region);
  if (role.partition !== regionPartition) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `IAM role partition '${role.partition}' does not match region '${input.region}' (partition '${regionPartition}').`,
      {
        details: { roleArn: input.roleArn, region: input.region, rolePartition: role.partition, regionPartition },
        hint: "Use a region in the same AWS partition as the IAM role ARN.",
      },
    );
  }

  if (!input.webIdentityToken || input.webIdentityToken.trim().length < 4) {
    throw new FlamingoError("INVALID_QUERY", "webIdentityToken must be a non-empty OIDC JWT.");
  }

  const roleSessionName = input.roleSessionName ?? "flamingo";
  if (!AWS_ROLE_SESSION_NAME_PATTERN.test(roleSessionName)) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `'${roleSessionName}' is not a valid AWS STS RoleSessionName.`,
      {
        details: { roleSessionName },
        hint: "RoleSessionName must be 2..64 characters matching [\\w+=,.@-].",
      },
    );
  }

  const durationSeconds = input.durationSeconds ?? DEFAULT_STS_DURATION_SECONDS;
  if (
    !Number.isInteger(durationSeconds) ||
    durationSeconds < MIN_STS_DURATION_SECONDS ||
    durationSeconds > MAX_STS_DURATION_SECONDS
  ) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `durationSeconds must be an integer between ${MIN_STS_DURATION_SECONDS} and ${MAX_STS_DURATION_SECONDS}.`,
      { details: { durationSeconds } },
    );
  }

  const endpoint =
    input.endpointUrl ?? `https://sts.${input.region}.${awsEndpointSuffix(role.partition)}/`;
  const form = new URLSearchParams({
    Action: "AssumeRoleWithWebIdentity",
    Version: "2011-06-15",
    RoleArn: input.roleArn,
    RoleSessionName: roleSessionName,
    WebIdentityToken: input.webIdentityToken,
    DurationSeconds: String(durationSeconds),
  });

  const fetchImpl = input.fetch ?? fetch;
  const timeoutMs = input.timeoutMs ?? DEFAULT_AWS_REQUEST_TIMEOUT_MS;

  let res: Response;
  try {
    res = await fetchImpl(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded; charset=utf-8",
        Accept: "application/xml",
      },
      body: form.toString(),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new FlamingoError("UPSTREAM_UNAVAILABLE", "Failed to reach AWS STS endpoint.", {
      retryable: true,
      cause: err,
      details: { service: "sts", action: "AssumeRoleWithWebIdentity", region: input.region },
      hint: "AWS STS could not be reached; check connectivity and retry with backoff.",
    });
  }

  const bodyText = await res.text();
  if (!res.ok) {
    throw stsFailureToFlamingoError("AssumeRoleWithWebIdentity", input.region, res.status, bodyText);
  }

  const credsBlock = extractXmlElement(bodyText, "Credentials");
  const accessKeyId = credsBlock ? extractXmlText(credsBlock, "AccessKeyId") : null;
  const secretAccessKey = credsBlock ? extractXmlText(credsBlock, "SecretAccessKey") : null;
  const sessionToken = credsBlock ? extractXmlText(credsBlock, "SessionToken") : null;
  const expiration = credsBlock ? extractXmlText(credsBlock, "Expiration") : null;
  const expiresAtMs = expiration ? Date.parse(expiration) : Number.NaN;

  if (!accessKeyId || !secretAccessKey || !sessionToken || !expiration || !Number.isFinite(expiresAtMs)) {
    throw new FlamingoError(
      "UPSTREAM_UNAVAILABLE",
      "AWS STS AssumeRoleWithWebIdentity returned an incomplete or malformed XML response.",
      {
        retryable: true,
        details: { service: "sts", action: "AssumeRoleWithWebIdentity", region: input.region },
      },
    );
  }

  const assumedRoleUserBlock = extractXmlElement(bodyText, "AssumedRoleUser");
  const assumedRoleArn = assumedRoleUserBlock ? extractXmlText(assumedRoleUserBlock, "Arn") : null;
  const assumedRoleId = assumedRoleUserBlock ? extractXmlText(assumedRoleUserBlock, "AssumedRoleId") : null;

  return {
    accessKeyId,
    secretAccessKey,
    sessionToken,
    expiration,
    expiresAtMs,
    ...(assumedRoleArn ? { assumedRoleArn } : {}),
    ...(assumedRoleId ? { assumedRoleId } : {}),
  };
}

export interface AwsCallerIdentityInput {
  region: string;
  credentials: AwsCredentials;
  fetch?: typeof fetch;
  timeoutMs?: number;
  date?: Date;
  endpointUrl?: string;
}

export interface AwsCallerIdentity {
  account: string;
  arn: string;
  userId: string;
}

/**
 * Signed `sts:GetCallerIdentity` probe helper to verify assumed AWS temporary credentials.
 */
export async function getAwsCallerIdentity(
  input: AwsCallerIdentityInput,
): Promise<AwsCallerIdentity> {
  assertValidRegion(input.region);
  const partition = partitionForAwsRegion(input.region);
  const endpoint =
    input.endpointUrl ?? `https://sts.${input.region}.${awsEndpointSuffix(partition)}/`;
  const body = "Action=GetCallerIdentity&Version=2011-06-15";

  const signed = await signAwsRequest({
    method: "POST",
    url: endpoint,
    headers: {
      "Content-Type": "application/x-www-form-urlencoded; charset=utf-8",
      Accept: "application/xml",
    },
    body,
    service: "sts",
    region: input.region,
    credentials: input.credentials,
    ...(input.date ? { date: input.date } : {}),
  });

  const fetchImpl = input.fetch ?? fetch;
  const timeoutMs = input.timeoutMs ?? DEFAULT_AWS_REQUEST_TIMEOUT_MS;

  let res: Response;
  try {
    res = await fetchImpl(endpoint, {
      method: "POST",
      headers: signed.headers,
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new FlamingoError("UPSTREAM_UNAVAILABLE", "Failed to reach AWS STS endpoint for GetCallerIdentity.", {
      retryable: true,
      cause: err,
      details: { service: "sts", action: "GetCallerIdentity", region: input.region },
    });
  }

  const bodyText = await res.text();
  if (!res.ok) {
    throw stsFailureToFlamingoError("GetCallerIdentity", input.region, res.status, bodyText);
  }

  const resultBlock = extractXmlElement(bodyText, "GetCallerIdentityResult") ?? bodyText;
  const account = extractXmlText(resultBlock, "Account");
  const arn = extractXmlText(resultBlock, "Arn");
  const userId = extractXmlText(resultBlock, "UserId");

  if (!account || !arn || !userId) {
    throw new FlamingoError(
      "UPSTREAM_UNAVAILABLE",
      "AWS STS GetCallerIdentity returned an incomplete XML response.",
      {
        retryable: true,
        details: { service: "sts", action: "GetCallerIdentity", region: input.region },
      },
    );
  }

  return { account, arn, userId };
}

/* -------------------------------------------------------------------------- */
/*  AWS IAM OIDC Role Trust Policy Builder                                    */
/* -------------------------------------------------------------------------- */

export interface AwsOidcTrustPolicyInput {
  /** Flamingo's HTTPS OIDC issuer URL (e.g. `https://flamingo.semistrict.com`). */
  issuer: string;
  /** Exact OIDC `sub` claim to pin (e.g. `org:<orgId>:connection:<connectionInstanceId>`). */
  subject: string;
  /** OIDC `aud` claim (defaults to `"sts.amazonaws.com"`). */
  audience?: string;
  /** Optional 12-digit AWS account ID; defaults to `<AWS_ACCOUNT_ID>` placeholder. */
  accountId?: string;
  /** AWS partition (`"aws"`, `"aws-cn"`, or `"aws-us-gov"`; defaults to `"aws"`). */
  partition?: AwsPartition;
}

export interface AwsOidcTrustPolicy {
  Version: "2012-10-17";
  Statement: [
    {
      Effect: "Allow";
      Principal: {
        Federated: string;
      };
      Action: "sts:AssumeRoleWithWebIdentity";
      Condition: {
        StringEquals: Record<string, string>;
      };
    },
  ];
}

/**
 * Build a copy-pasteable AWS IAM Role Trust Policy JSON document for OIDC Web Identity Federation.
 *
 * Strips `https://` and any trailing `/` from `issuer` when forming the IAM OIDC provider ARN
 * and `<issuerHost>:aud` / `<issuerHost>:sub` `StringEquals` condition keys per the AWS IAM spec.
 */
export function buildAwsOidcTrustPolicy(input: AwsOidcTrustPolicyInput): AwsOidcTrustPolicy {
  let parsedIssuer: URL;
  try {
    parsedIssuer = new URL(input.issuer);
  } catch {
    throw new FlamingoError("INVALID_QUERY", `'${input.issuer}' is not a valid OIDC issuer URL.`, {
      details: { issuer: input.issuer },
      hint: "AWS IAM OIDC providers require an HTTPS issuer URL (for example, 'https://flamingo.semistrict.com').",
    });
  }

  if (parsedIssuer.protocol !== "https:" || parsedIssuer.search || parsedIssuer.hash || parsedIssuer.username || parsedIssuer.password) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `OIDC issuer '${input.issuer}' must be an HTTPS URL without query string, fragment, or credentials.`,
      { details: { issuer: input.issuer } },
    );
  }

  const subject = input.subject.trim();
  if (!subject) {
    throw new FlamingoError("INVALID_QUERY", "OIDC trust policy requires a non-empty subject.");
  }

  const audience = (input.audience ?? DEFAULT_AWS_OIDC_AUDIENCE).trim();
  if (!audience) {
    throw new FlamingoError("INVALID_QUERY", "OIDC trust policy requires a non-empty audience.");
  }

  const accountId = input.accountId ?? "<AWS_ACCOUNT_ID>";
  if (input.accountId !== undefined && !/^\d{12}$/.test(input.accountId)) {
    throw new FlamingoError("INVALID_QUERY", `'${input.accountId}' is not a 12-digit AWS account ID.`, {
      details: { accountId: input.accountId },
    });
  }

  const partition = input.partition ?? "aws";
  if (!AWS_PARTITIONS.includes(partition)) {
    throw new FlamingoError("INVALID_QUERY", `Unknown AWS partition '${String(partition)}'.`);
  }

  const trimmedPath = parsedIssuer.pathname.replace(/\/+$/, "");
  const issuerProvider = `${parsedIssuer.host}${trimmedPath}`;

  return {
    Version: "2012-10-17",
    Statement: [
      {
        Effect: "Allow",
        Principal: {
          Federated: `arn:${partition}:iam::${accountId}:oidc-provider/${issuerProvider}`,
        },
        Action: "sts:AssumeRoleWithWebIdentity",
        Condition: {
          StringEquals: {
            [`${issuerProvider}:aud`]: audience,
            [`${issuerProvider}:sub`]: subject,
          },
        },
      },
    ],
  };
}
