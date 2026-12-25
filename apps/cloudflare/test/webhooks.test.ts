import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { MAX_WEBHOOK_BODY_BYTES, webhookPath } from "@flamingo/protocol";
import { failure, setup } from "./code-setup.ts";
import { deployTestConfigDo } from "./git-site-helper.ts";

const ORIGIN = "https://flamingo.test";
const SECRET = "a secret shared with the forge";

async function signatureOf(body: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const bytes = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
  return `sha256=${[...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

/** Keeps each push once, however often it is sent, and answers in the way the push asks for. */
const PUSHES = `export default class Pushes {
  async onPush(event) {
    const push = JSON.parse(event.body);
    if (push.fail) throw new Error("the inner reason");
    await this.env.DB.transaction(async (tx) => {
      const id = event.headers["x-delivery"];
      if (await tx.get("pushes/" + id)) return;
      tx.create("pushes", { ...push, event, caller: this.env.CALLER.uid }, { id });
    });
    return push.answer;
  }
}`;

async function forge(label: string, verify: Record<string, unknown> = { type: "hmac-sha256", header: "X-Signature", prefix: "sha256=" }, secret: string | null = SECRET) {
  const t = await setup(label);
  const api = {
    hosts: ["api.forge.example.com"],
    auth: { type: "none" },
    webhook: { bindingName: "PUSHES", method: "onPush", verify, secret: secret === null ? null : { $secret: secret } },
  };
  await deployTestConfigDo(t.dbStub, t.owner, { bindings: { PUSHES: { description: "Pushes.", source: PUSHES } }, apis: { forge: api } });
  const url = `${ORIGIN}${webhookPath(t.owner.orgId, t.databaseId, "forge")}`;
  const post = async (push: unknown, headers: Record<string, string> = {}, query = "") => {
    const body = JSON.stringify(push);
    return SELF.fetch(url + query, { method: "POST", body, headers: { "X-Delivery": "d1", "X-Signature": await signatureOf(body), ...headers } });
  };
  return { ...t, api, url, post };
}

describe("webhooks: outside APIs calling a binding", () => {
  it("calls the method with what the service signed, as the webhook", async () => {
    const t = await forge("hook");
    const res = await t.post({ ref: "main" }, { Cookie: "a=b", "CF-Connecting-IP": "192.0.2.1" }, "?kind=push");
    expect([res.status, await res.text()]).toEqual([204, ""]);
    const stored = await t.readDoc("pushes/d1");
    expect(stored?.data).toMatchObject({ ref: "main", caller: "sys_webhook:forge", event: { api: "forge", query: { kind: "push" }, body: '{"ref":"main"}' } });
    const { headers } = stored!.data.event as { headers: Record<string, string> };
    expect(headers["x-delivery"]).toBe("d1");
    expect(Object.keys(headers).filter((name) => /^(cookie|cf-)/.test(name))).toEqual([]);

    // Sent again: the method runs, and finds that it has it.
    expect((await t.post({ ref: "main" })).status).toBe(204);
    expect(await t.readDoc("pushes/d1")).toMatchObject({ version: 1 });
  });

  it("runs nothing for anyone who does not hold the secret", async () => {
    const t = await forge("hook-forged");
    const forged = await t.post({ ref: "evil" }, { "X-Signature": `sha256=${"0".repeat(64)}` });
    expect([forged.status, ((await forged.json()) as { error: { code: string } }).error.code]).toEqual([401, "UNAUTHENTICATED"]);
    expect((await SELF.fetch(t.url, { method: "POST", body: "{}" })).status).toBe(401);
    expect(await t.readDoc("pushes/d1")).toBeNull();

    expect((await SELF.fetch(t.url)).status).toBe(405);
    expect((await SELF.fetch(t.url, { method: "POST", body: "x".repeat(MAX_WEBHOOK_BODY_BYTES + 1) })).status).toBe(413);
    for (const missing of [t.url.replace("forge", "other"), t.url.replace(/site_[^/]+/, "site_nobody"), `${ORIGIN}/webhooks/x`]) {
      expect((await SELF.fetch(missing, { method: "POST", body: "{}" })).status).toBe(404);
    }
  });

  it("answers with what the method returns, as nothing a browser would run", async () => {
    const t = await forge("hook-answer");
    const text = await t.post({ answer: { body: "<script>alert(1)</script>" } });
    expect([text.status, text.headers.get("Content-Type"), text.headers.get("X-Content-Type-Options"), await text.text()]).toEqual([
      200, "text/plain; charset=utf-8", "nosniff", "<script>alert(1)</script>",
    ]);
    const json = await t.post({ answer: { status: 202, body: { ok: true } } });
    expect([json.status, await json.json()]).toEqual([202, { ok: true }]);

    // A failure asks for another try, and keeps the reason for the site's log.
    const failed = await t.post({ fail: true });
    expect(failed.status).toBe(500);
    expect(await failed.text()).not.toContain("the inner reason");
  });

  it("takes nothing until its secret is entered, which only its owners see is set", async () => {
    const t = await forge("hook-secret", { type: "token", header: "X-Token" }, null);
    expect((await t.post({}, { "X-Token": "" })).status).toBe(409);
    const listed = async () => ((await t.backend.apisList(t.owner, { siteId: t.databaseId })) as { apis: Array<{ webhook: Record<string, unknown> }> }).apis[0]!.webhook;
    expect(await listed()).toMatchObject({ url: t.url, secret: null });

    const request = await t.dbStub.createSecretRequest(t.owner, { path: "flamingo:apis/forge", field: "webhook.secret" });
    await t.dbStub.fulfillSecretRequest(t.owner, request.id, SECRET);
    expect(await listed()).toMatchObject({ secret: { $secret: true } });
    expect(JSON.stringify(await listed())).not.toContain(SECRET);
    expect((await t.post({}, { "X-Token": SECRET })).status).toBe(204);
    // The method does not get the secret with the other headers.
    expect(JSON.stringify((await t.readDoc("pushes/d1"))?.data)).not.toContain(SECRET);
  });

  it("is deployed only with the binding and the method it calls", async () => {
    const t = await forge("hook-deploy");
    const webhook = { ...t.api.webhook, secret: null, method: "onPull" };
    const refused = await failure(deployTestConfigDo(t.dbStub, t.owner, { apis: { forge: { ...t.api, webhook } } }));
    expect(refused.message).toContain("The webhook of API 'forge' references unknown or disallowed method 'onPull' on binding 'PUSHES'");
  });
});
