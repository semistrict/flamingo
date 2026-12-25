import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { WebhookVerifySchema } from "@flamingo/protocol";
import { isWebhookAuthentic } from "./webhooks.ts";

const NOW = Date.parse("2026-12-25T12:00:00Z");
const SECONDS = String(NOW / 1000);
const BODY = '{"text":"héllo"}';
const sign = (key: string | Buffer, text: string, encoding: "hex" | "base64" = "hex") => createHmac("sha256", key).update(text, "utf8").digest(encoding);
const check = (verify: unknown, secret: string, headers: Record<string, string>, { body = BODY, now = NOW } = {}) =>
  isWebhookAuthentic(WebhookVerifySchema.parse(verify), secret, { headers, body: new TextEncoder().encode(body) }, now);

describe("isWebhookAuthentic", () => {
  it("checks a signature of the body", async () => {
    const verify = { type: "hmac-sha256", header: "X-Hub-Signature-256", prefix: "sha256=" };
    // The example of GitHub's documentation.
    const known = { "x-hub-signature-256": "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17" };
    expect(await check(verify, "It's a Secret to Everybody", known, { body: "Hello, World!" })).toBe(true);
    expect(await check(verify, "It's a Secret to Everybody", known, { body: "Hello, World?" })).toBe(false);
    expect(await check(verify, "another", known, { body: "Hello, World!" })).toBe(false);
    for (const value of ["", "sha256=", "sha256=zz", "sha1=757107ea", known["x-hub-signature-256"].slice(7)]) {
      expect(await check(verify, "It's a Secret to Everybody", { "x-hub-signature-256": value }, { body: "Hello, World!" })).toBe(false);
    }
    expect(await check(verify, "It's a Secret to Everybody", {}, { body: "Hello, World!" })).toBe(false);
    expect(await check(verify, "", { "x-hub-signature-256": `sha256=${"0".repeat(64)}` })).toBe(false);
  });

  it("checks a signed time, in a header of its own or beside the signatures, and refuses old ones", async () => {
    const own = { type: "hmac-sha256", header: "X-Signature", prefix: "v0=", payload: "v0:{timestamp}:{body}", timestamp: { header: "X-Timestamp" } };
    const headers = { "x-timestamp": SECONDS, "x-signature": `v0=${sign("key", `v0:${SECONDS}:${BODY}`)}` };
    expect(await check(own, "key", headers)).toBe(true);
    expect(await check(own, "key", headers, { now: NOW + 299_000 })).toBe(true);
    expect(await check(own, "key", headers, { now: NOW + 301_000 })).toBe(false);
    expect(await check(own, "key", { ...headers, "x-timestamp": String(NOW / 1000 + 1) })).toBe(false);
    expect(await check(own, "key", { ...headers, "x-timestamp": "" })).toBe(false);

    const beside = { type: "hmac-sha256", header: "Sig", prefix: "v1=", payload: "{timestamp}.{body}", timestamp: { header: "Sig", prefix: "t=" } };
    const good = sign("key", `${SECONDS}.${BODY}`);
    expect(await check(beside, "key", { sig: `t=${SECONDS},v1=${"0".repeat(64)},v1=${good},v0=x` })).toBe(true);
    expect(await check(beside, "key", { sig: `t=${SECONDS},v0=${good}` })).toBe(false);
  });

  it("checks base64 signatures under a base64 secret, with another header signed", async () => {
    const verify = {
      type: "hmac-sha256", header: "webhook-signature", encoding: "base64", secretEncoding: "base64",
      payload: "{webhook-id}.{timestamp}.{body}", timestamp: { header: "webhook-timestamp" },
    };
    const key = Buffer.from("0123456789abcdef0123456789abcdef");
    const headers = { "webhook-id": "msg_1", "webhook-timestamp": SECONDS, "webhook-signature": `v1,${sign(key, `msg_1.${SECONDS}.${BODY}`, "base64")}` };
    expect(await check(verify, `whsec_${key.toString("base64")}`, headers)).toBe(true);
    expect(await check(verify, `whsec_${key.toString("base64")}`, { ...headers, "webhook-id": "msg_2" })).toBe(false);
    expect(await check(verify, "whsec_", headers)).toBe(false);
  });

  it("checks a token", async () => {
    const verify = { type: "token", header: "X-Token" };
    expect(await check(verify, "abc", { "x-token": "abc" })).toBe(true);
    expect(await check(verify, "abc", { "x-token": "abd" })).toBe(false);
    expect(await check(verify, "", {})).toBe(false);
  });

  it("refuses declarations that prove nothing", () => {
    const verify = { type: "hmac-sha256", header: "S" };
    for (const bad of [{ payload: "{timestamp}" }, { payload: "{timestamp}.{body}" }, { timestamp: { header: "T" } }, { payload: "{body}{body}" }, { payload: "{body" }]) {
      expect(WebhookVerifySchema.safeParse({ ...verify, ...bad }).success).toBe(false);
    }
  });
});
