import { FlamingoError, type matchProviderByHosts } from "@flamingo/protocol";
import { signAwsRequest, validateAwsServiceHost } from "@flamingo/core";
import { denied } from "../../dos/connections.ts";
import type { SharedApiCallPlan } from "../../dos/shared-api.ts";
import { readBoundedBytes } from "../../http.ts";
import { SITE_REQUEST_HEADER } from "../shell-config.ts";
import { collectCredentialTokens, headerContainsSecret } from "./scrubbing.ts";
import { MAX_API_PROXY_BODY_BYTES } from "./shared.ts";

type MatchedProvider = ReturnType<typeof matchProviderByHosts>;

/** Request headers never forwarded to an outside API (credentials, routing and method overrides). */
const DROPPED_REQUEST_HEADERS = new Set([
  "authorization",
  "cookie",
  "host",
  "origin",
  "referer",
  "connection",
  "content-length",
  "transfer-encoding",
  "forwarded",
  "via",
  "x-real-ip",
  "true-client-ip",
  // Method and URL overrides would bypass the API's `methods` and `paths` allowlists.
  "x-http-method-override",
  "x-http-method",
  "x-method-override",
  "x-original-method",
  "x-original-url",
  "x-rewrite-url",
  SITE_REQUEST_HEADER.toLowerCase(),
]);
const DROPPED_REQUEST_HEADER_PREFIXES = ["cf-", "x-forwarded-", "x-flamingo-", "sec-"];

/**
 * Response headers passed back from an outside API. Responses are served from Flamingo's origin,
 * so headers that act on the origin (cookies, Clear-Site-Data, HSTS, reporting) never pass.
 */
const FORWARDED_RESPONSE_HEADERS = new Set([
  "content-type",
  "content-language",
  "content-disposition",
  "etag",
  "last-modified",
  "location",
  "retry-after",
  "link",
  "date",
  "expires",
  "vary",
]);
const SHARED_REQUEST_HEADERS = new Set(["content-type", "accept", "accept-language", "if-none-match"]);
const SHARED_RESPONSE_HEADERS = new Set(["content-type", "etag", "retry-after"]);
const BLOCKED_X_RESPONSE_HEADERS = new Set([
  "x-frame-options",
  "x-xss-protection",
  "x-content-type-options",
  "x-dns-prefetch-control",
]);

function forwardedResponseHeader(name: string): boolean {
  const lower = name.toLowerCase();
  return FORWARDED_RESPONSE_HEADERS.has(lower) || (lower.startsWith("x-") && !BLOCKED_X_RESPONSE_HEADERS.has(lower));
}

export function apiProxyBodyTooLarge(byteLength?: number): FlamingoError {
  return new FlamingoError(
    "ASSET_TOO_LARGE",
    `API proxy request body exceeds the ${MAX_API_PROXY_BODY_BYTES} byte limit.`,
    {
      details: {
        maxBytes: MAX_API_PROXY_BODY_BYTES,
        ...(byteLength !== undefined ? { byteLength } : {}),
      },
      hint: "Reduce the API proxy request body to 10 MiB or less.",
    },
  );
}

export async function assertProxyContentLength(request: Request): Promise<void> {
  const rawContentLength = request.headers.get("Content-Length");
  if (rawContentLength === null) return;
  const contentLength = Number(rawContentLength.trim());
  if (Number.isFinite(contentLength) && contentLength > MAX_API_PROXY_BODY_BYTES) {
    await request.body?.cancel().catch(() => undefined);
    throw apiProxyBodyTooLarge(contentLength);
  }
}

export async function readProxyBody(request: Request): Promise<Uint8Array> {
  const bytes = await readBoundedBytes(request.body, MAX_API_PROXY_BODY_BYTES + 1);
  if (bytes === null) {
    throw apiProxyBodyTooLarge();
  }
  return bytes;
}

export async function buildOutgoingRequest(
  request: Request,
  target: URL,
  credentials: SharedApiCallPlan,
  provider: MatchedProvider,
  rawBody: Uint8Array | undefined,
): Promise<{ outgoingTarget: URL; outgoingHeaders: Headers; body: Uint8Array | undefined }> {
  let body: Uint8Array | undefined = rawBody;

  const headers = new Headers(provider?.defaultHeaders);
  for (const [name, value] of request.headers) {
    const lower = name.toLowerCase();
    if (
      credentials.shared &&
      !SHARED_REQUEST_HEADERS.has(lower) &&
      !provider?.allowedRequestHeaders?.includes(lower)
    ) {
      continue;
    }
    if (DROPPED_REQUEST_HEADERS.has(lower) || DROPPED_REQUEST_HEADER_PREFIXES.some((p) => lower.startsWith(p))) {
      continue;
    }
    headers.set(name, value);
  }
  if (credentials.tools?.length) {
    if (!body || target.search) denied("Use an MCP tool call without query parameters.");
    let call;
    try {
      call = JSON.parse(new TextDecoder().decode(body));
    } catch {
      denied("Expected a JSON MCP tool call.");
    }
    if (
      call?.jsonrpc !== "2.0" ||
      call.method !== "tools/call" ||
      !credentials.tools.includes(call.params?.name) ||
      !["string", "number"].includes(typeof call.id)
    ) {
      denied("This MCP tool is outside the approved grant.");
    }
    // Forward one canonical call. Extra fields and batches cannot introduce more operations.
    body = new TextEncoder().encode(
      JSON.stringify({
        jsonrpc: "2.0",
        id: call.id,
        method: "tools/call",
        params: { name: call.params.name, arguments: call.params.arguments ?? {} },
      }),
    );
    headers.set("Content-Type", "application/json");
    headers.set("Accept", "application/json, text/event-stream");
  }

  const outgoingTarget = new URL(target);
  for (const [name, value] of Object.entries(credentials.headers)) headers.set(name, value);
  for (const [name, value] of Object.entries(credentials.query)) outgoingTarget.searchParams.set(name, value);

  let outgoingHeaders = headers;
  if (credentials.awsSigV4) {
    const validated = validateAwsServiceHost(outgoingTarget.hostname, credentials.awsSigV4.region);
    headers.delete("authorization");
    headers.delete("x-amz-date");
    headers.delete("x-amz-security-token");
    headers.delete("x-amz-content-sha256");
    const signed = await signAwsRequest({
      method: request.method,
      url: outgoingTarget,
      headers,
      body,
      service: validated.service,
      region: validated.signingRegion,
      credentials: credentials.awsSigV4.credentials,
    });
    outgoingHeaders = signed.headers;
  }

  return { outgoingTarget, outgoingHeaders, body };
}

export function buildProxyResponseHeaders(
  upstreamHeaders: Headers,
  credentials: SharedApiCallPlan,
  provider: MatchedProvider,
): Headers {
  const hasSecretQuery = credentials.hasSecretQuery ?? Object.keys(credentials.query).length > 0;
  const secretTokens = collectCredentialTokens(credentials);
  const responseHeaders = new Headers({ "Cache-Control": "no-store" });
  for (const [name, value] of upstreamHeaders) {
    const lower = name.toLowerCase();
    if (credentials.shared && !SHARED_RESPONSE_HEADERS.has(lower) && !provider?.allowedResponseHeaders?.includes(lower)) {
      continue;
    }
    // Pagination and redirect URLs may repeat injected secret query credentials.
    if (hasSecretQuery && (lower === "link" || lower === "location")) continue;
    if (credentials.shared && lower === "location") continue;
    if (!forwardedResponseHeader(name)) continue;
    if (headerContainsSecret(value, secretTokens)) continue;
    responseHeaders.set(name, value);
  }
  return responseHeaders;
}
