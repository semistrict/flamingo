import type { WebhookVerify } from "@flamingo/protocol";
import { timingSafeEqualStrings } from "./assets.ts";

const utf8 = new TextEncoder();

/** What came in: `headers` by lowercase name. */
export interface WebhookRequest {
  headers: Readonly<Record<string, string>>;
  body: Uint8Array;
}

/** Whether whoever sent `request` holds `secret`, as `verify` says they show it. */
export async function isWebhookAuthentic(verify: WebhookVerify, secret: string, request: WebhookRequest, now: number): Promise<boolean> {
  const header = (name: string) => request.headers[name.toLowerCase()] ?? "";
  if (verify.type === "token") return secret !== "" && timingSafeEqualStrings(header(verify.header), secret);

  let timestamp = "";
  if (verify.timestamp) {
    timestamp = valuesOf(header(verify.timestamp.header), verify.timestamp.prefix)[0] ?? "";
    if (!/^\d{1,12}$/.test(timestamp)) return false;
    if (Math.abs(now / 1000 - Number(timestamp)) > verify.timestamp.toleranceSeconds) return false;
  }
  const keyBytes = verify.secretEncoding === "base64" ? decoded(secret.slice(secret.lastIndexOf("_") + 1), "base64") : utf8.encode(secret);
  if (!keyBytes || keyBytes.byteLength === 0) return false;

  const fill = (text: string) => text.replace(/\{([^}]+)\}/g, (_, name: string) => (name === "timestamp" ? timestamp : header(name)));
  const [before, after] = verify.payload.split("{body}").map((text) => utf8.encode(fill(text)));
  const signed = concat([before!, request.body, after!]);

  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  for (const value of valuesOf(header(verify.header), verify.prefix)) {
    const signature = decoded(value, verify.encoding);
    // `verify` takes the same time wherever they differ.
    if (signature && (await crypto.subtle.verify("HMAC", key, signature, signed))) return true;
  }
  return false;
}

/** Most values one header is searched for: a sender sends one or two, while its keys change. */
const MAX_VALUES = 10;

function valuesOf(header: string, prefix: string): string[] {
  return header
    .split(/[\s,]+/)
    .filter((value) => value.startsWith(prefix) && value.length > prefix.length)
    .slice(0, MAX_VALUES)
    .map((value) => value.slice(prefix.length));
}

function decoded(text: string, encoding: "hex" | "base64"): Uint8Array<ArrayBuffer> | null {
  if (encoding === "hex") {
    if (text.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(text)) return null;
    return Uint8Array.from({ length: text.length / 2 }, (_, i) => Number.parseInt(text.slice(i * 2, i * 2 + 2), 16));
  }
  try {
    return Uint8Array.from(atob(text), (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
}

function concat(parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((size, part) => size + part.byteLength, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
}
