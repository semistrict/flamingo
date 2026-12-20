import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { doNames, type AuthContext } from "@flamingo/protocol";
import { handleApiRequest } from "../src/sites/apis.ts";
import { env } from "./env.ts";
import { APP_ORIGIN, fakeBouncer } from "./fake-bouncer.ts";

async function signInMember(sub: string, bouncerOrgId: string, roles: string[] = ["member"]) {
  const id_token = fakeBouncer.signIdToken({
    sub,
    name: sub,
    org_id: bouncerOrgId,
    org_name: "Proxy Secret Leak Org",
    roles,
    permissions: ["db:manage"],
  });
  const cookie = await fakeBouncer.signIn({ id_token });
  const headers = { Cookie: cookie, Origin: APP_ORIGIN, "X-Flamingo-Site": "1" };
  const me = await (
    await SELF.fetch(`${APP_ORIGIN}/auth/me`, { headers })
  ).json<{ user: { id: string }; org: { orgId: string } }>();
  const uid = me.user.id;
  const orgId = me.org.orgId;
  const auth: AuthContext = {
    uid,
    orgId,
    member: { id: `mem_${orgId}:${uid}`, roles, dbGrants: ["*"] },
    dbRoles: [],
    principalType: "user",
    claims: { name: sub },
    session: null,
    agent: null,
    scopes: ["*"],
    issuer: null,
    personalSession: true,
  };
  return { uid, orgId, auth, headers };
}

function allHeaderValues(headers: Headers): string {
  return [...headers.entries()].map(([k, v]) => `${k}: ${v}`).join("\n");
}

describe("Wave 32A (H1) — API proxy prevents write-only $secret response-header leaks", () => {
  it("strips Link, Location, and echoing X-* headers containing query or header $secret values while preserving benign headers", { timeout: 30_000 }, async () => {
    fakeBouncer.reset();
    const restoreBouncer = fakeBouncer.install();
    const origFetch = globalThis.fetch;

    const querySecret = "sk_live_query_123";
    const headerSecret = "sk_live_header_456";
    const bearerSecret = "sk_live_bearer_789";
    const specialQuerySecret = "sk+live/query=987";

    let scenario: "link" | "redirect" | "echo" | "encoded" = "link";
    const upstreamRequests: Array<{ url: string; headers: Record<string, string> }> = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      const parsed = new URL(req.url);
      if (parsed.hostname === "api.example.com") {
        upstreamRequests.push({ url: req.url, headers: Object.fromEntries(req.headers) });
        if (scenario === "link") {
          return Response.json(
            { items: [1, 2] },
            {
              status: 200,
              headers: {
                Link: `<https://api.example.com/v1/items?page=2&api_key=${querySecret}>; rel="next"`,
                "X-RateLimit-Remaining": "42",
                "X-Request-Id": "req_safe_1",
              },
            },
          );
        }
        if (scenario === "redirect") {
          return new Response(null, {
            status: 302,
            headers: {
              Location: `https://api.example.com/v1/items?api_key=${querySecret}`,
              "X-RateLimit-Remaining": "41",
            },
          });
        }
        if (scenario === "echo") {
          return Response.json(
            { items: [] },
            {
              status: 200,
              headers: {
                "X-Echo-Url": `https://api.example.com/v1/items?api_key=${querySecret}`,
                "X-Echo-Secret": headerSecret,
                "X-Echo-Bearer": bearerSecret,
                "X-Echo-Encoded": `https://api.example.com/v1/items?api_key=${encodeURIComponent(querySecret)}`,
                "X-RateLimit-Remaining": "40",
                "X-Request-Id": "req_safe_3",
              },
            },
          );
        }
        return Response.json(
          { items: [] },
          {
            status: 200,
            headers: {
              "X-Echo-Special-Encoded": `https://api.example.com/v1/items?alt_key=${encodeURIComponent(specialQuerySecret)}`,
              "X-Echo-Special-LowerHex": `https://api.example.com/v1/items?alt_key=${encodeURIComponent(specialQuerySecret).toLowerCase()}`,
              "X-RateLimit-Remaining": "39",
            },
          },
        );
      }
      return origFetch(input, init);
    }) as typeof fetch;

    try {
      const bouncerOrgId = "org_h1_proxy_secret_leak";
      const owner = await signInMember("h1-owner", bouncerOrgId, ["member"]);
      const viewer = await signInMember("h1-viewer", bouncerOrgId, ["member"]);

      const createRes = await SELF.fetch(`${APP_ORIGIN}/api/console/databases`, {
        method: "POST",
        headers: { ...owner.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Secret Leak Test DB" }),
      });
      expect(createRes.status).toBe(201);
      const dbMeta = (await createRes.json()) as { id: string; orgId: string };
      const db = env.DATABASE_DO.getByName(doNames.database(owner.orgId, dbMeta.id));

      // Install a database-local flamingo:apis entry with query + header $secret credentials.
      await db.createRecord(
        owner.auth,
        "flamingo:apis",
        {
          name: "Example API",
          hosts: ["api.example.com"],
          paths: ["/v1/"],
          methods: ["GET"],
          auth: {
            type: "headers",
            query: {
              api_key: { $secret: querySecret },
              alt_key: { $secret: specialQuerySecret },
            },
            headers: {
              "X-Api-Secret": { $secret: headerSecret },
              Authorization: { $secret: `Bearer ${bearerSecret}` },
            },
          },
        },
        { id: "example" },
      );

      // Allow non-owner members to invoke the API.
      await db.rulesApply(owner.auth, {
        rules: `match /flamingo:apis/{api} {\n  allow invoke: if true;\n}\n`,
        indexes: [],
      });

      const proxyUrl = `${APP_ORIGIN}/v1/orgs/${encodeURIComponent(owner.orgId)}/dbs/${encodeURIComponent(dbMeta.id)}/apis/proxy/api.example.com/v1/items`;
      const assertNoSecrets = (headers: Headers) => {
        const dump = allHeaderValues(headers);
        expect(dump).not.toContain(querySecret);
        expect(dump).not.toContain(headerSecret);
        expect(dump).not.toContain(bearerSecret);
        expect(dump).not.toContain(specialQuerySecret);
        expect(dump).not.toContain(encodeURIComponent(specialQuerySecret));
        expect(dump.toLowerCase()).not.toContain(encodeURIComponent(specialQuerySecret).toLowerCase());
      };

      // 1. Upstream 200 with pagination Link repeating query credential
      scenario = "link";
      const linkRes = await SELF.fetch(proxyUrl, { headers: viewer.headers });
      expect(linkRes.status).toBe(200);
      expect(linkRes.headers.get("link")).toBeNull();
      expect(linkRes.headers.get("x-ratelimit-remaining")).toBe("42");
      expect(linkRes.headers.get("x-request-id")).toBe("req_safe_1");
      assertNoSecrets(linkRes.headers);

      // Verify upstream actually received the injected query + header credentials
      expect(upstreamRequests[0]!.url).toContain(`api_key=${querySecret}`);
      expect(upstreamRequests[0]!.headers["x-api-secret"]).toBe(headerSecret);
      expect(upstreamRequests[0]!.headers.authorization).toBe(`Bearer ${bearerSecret}`);

      // 2. Upstream 302 redirect with Location repeating query credential
      scenario = "redirect";
      const redirectRes = await SELF.fetch(proxyUrl, { headers: viewer.headers, redirect: "manual" });
      expect(redirectRes.status).toBe(302);
      expect(redirectRes.headers.get("location")).toBeNull();
      expect(redirectRes.headers.get("x-ratelimit-remaining")).toBe("41");
      assertNoSecrets(redirectRes.headers);

      // 3. Upstream 200 with X-* headers echoing query, header, and stripped Bearer credentials
      scenario = "echo";
      const echoRes = await SELF.fetch(proxyUrl, { headers: viewer.headers });
      expect(echoRes.status).toBe(200);
      expect(echoRes.headers.get("x-echo-url")).toBeNull();
      expect(echoRes.headers.get("x-echo-secret")).toBeNull();
      expect(echoRes.headers.get("x-echo-bearer")).toBeNull();
      expect(echoRes.headers.get("x-echo-encoded")).toBeNull();
      expect(echoRes.headers.get("x-ratelimit-remaining")).toBe("40");
      expect(echoRes.headers.get("x-request-id")).toBe("req_safe_3");
      assertNoSecrets(echoRes.headers);

      // 4. Upstream 200 with URL-encoded special-character query secret (both upper & lower hex)
      scenario = "encoded";
      const encodedRes = await SELF.fetch(proxyUrl, { headers: viewer.headers });
      expect(encodedRes.status).toBe(200);
      expect(encodedRes.headers.get("x-echo-special-encoded")).toBeNull();
      expect(encodedRes.headers.get("x-echo-special-lowerhex")).toBeNull();
      expect(encodedRes.headers.get("x-ratelimit-remaining")).toBe("39");
      assertNoSecrets(encodedRes.headers);
    } finally {
      globalThis.fetch = origFetch;
      restoreBouncer();
    }
  });

  it("preserves Content-Type and Link headers when static headers/query values are non-secret", async () => {
    const restoreBouncer = fakeBouncer.install();
    const origFetch = globalThis.fetch;
    const headerSecret = "sk_live_only_this_is_secret";

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const reqUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (reqUrl.startsWith("https://plain.example.com/v1/items")) {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            Link: '<https://plain.example.com/v1/items?page=2&format=json>; rel="next"',
            "X-Version": "2024-01-01",
            "X-Leaked": headerSecret,
          },
        });
      }
      return origFetch(input, init);
    }) as typeof fetch;

    try {
      const bouncerOrgId = "org_h1_proxy_nonsecret_preserve";
      const owner = await signInMember("h1-ns-owner", bouncerOrgId, ["member"]);

      const createRes = await SELF.fetch(`${APP_ORIGIN}/api/console/databases`, {
        method: "POST",
        headers: { ...owner.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Non-Secret Preserve DB" }),
      });
      expect(createRes.status).toBe(201);
      const dbMeta = (await createRes.json()) as { id: string; orgId: string };
      const db = env.DATABASE_DO.getByName(doNames.database(owner.orgId, dbMeta.id));

      await db.createRecord(
        owner.auth,
        "flamingo:apis",
        {
          name: "Plain API",
          hosts: ["plain.example.com"],
          paths: ["/v1/"],
          methods: ["GET"],
          auth: {
            type: "headers",
            query: { format: "json" },
            headers: {
              Accept: "application/json",
              "X-Api-Version": "2024-01-01",
              Authorization: { $secret: `Bearer ${headerSecret}` },
            },
          },
        },
        { id: "plain" },
      );

      const proxyUrl = `${APP_ORIGIN}/v1/orgs/${encodeURIComponent(owner.orgId)}/dbs/${encodeURIComponent(dbMeta.id)}/apis/proxy/plain.example.com/v1/items`;
      const res = await SELF.fetch(proxyUrl, { headers: owner.headers });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("application/json; charset=utf-8");
      expect(res.headers.get("link")).toBe('<https://plain.example.com/v1/items?page=2&format=json>; rel="next"');
      expect(res.headers.get("x-version")).toBe("2024-01-01");
      expect(res.headers.get("x-leaked")).toBeNull();
    } finally {
      globalThis.fetch = origFetch;
      restoreBouncer();
    }
  });
});

describe("Wave 34C (M3) — API proxy authorizes before body read and bounds request body size", () => {
  it("never pulls a single byte from the request stream when allow invoke is denied", { timeout: 30_000 }, async () => {
    fakeBouncer.reset();
    const restoreBouncer = fakeBouncer.install();
    const origFetch = globalThis.fetch;
    let upstreamCalls = 0;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const reqUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (reqUrl.startsWith("https://denied.example.com/")) {
        upstreamCalls++;
        return Response.json({ ok: true });
      }
      return origFetch(input, init);
    }) as typeof fetch;

    try {
      const bouncerOrgId = "org_m3_denied_stream";
      const owner = await signInMember("m3-denied-owner", bouncerOrgId, ["member"]);
      const viewer = await signInMember("m3-denied-viewer", bouncerOrgId, ["member"]);

      const createRes = await SELF.fetch(`${APP_ORIGIN}/api/console/databases`, {
        method: "POST",
        headers: { ...owner.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "M3 Denied Stream DB" }),
      });
      expect(createRes.status).toBe(201);
      const dbMeta = (await createRes.json()) as { id: string; orgId: string };
      const db = env.DATABASE_DO.getByName(doNames.database(owner.orgId, dbMeta.id));

      await db.createRecord(
        owner.auth,
        "flamingo:apis",
        {
          name: "Denied API",
          hosts: ["denied.example.com"],
          paths: ["/v1/"],
          methods: ["POST"],
          auth: { type: "none" },
        },
        { id: "denied-api" },
      );
      await db.rulesApply(owner.auth, {
        rules: `match /flamingo:apis/{api} {\n  allow invoke: if false;\n}\n`,
        indexes: [],
      });

      let bytesPulled = 0;
      const chunk = new Uint8Array(64 * 1024);
      let remainingChunks = 4;
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            if (remainingChunks <= 0) {
              controller.close();
              return;
            }
            remainingChunks--;
            bytesPulled += chunk.byteLength;
            controller.enqueue(chunk);
          },
        },
        { highWaterMark: 0 },
      );

      const proxyUrl = new URL(
        `${APP_ORIGIN}/v1/orgs/${encodeURIComponent(owner.orgId)}/dbs/${encodeURIComponent(dbMeta.id)}/apis/proxy/denied.example.com/v1/upload`,
      );
      const req = new Request(proxyUrl, {
        method: "POST",
        headers: { ...viewer.headers, "Content-Type": "application/octet-stream" },
        body: stream,
      });

      const res = await handleApiRequest(req, env, proxyUrl);
      expect(res).not.toBeNull();
      expect(res!.status).toBe(403);
      const body = (await res!.json()) as { error: { code: string } };
      expect(body.error.code).toBe("RULE_DENIED");
      expect(bytesPulled).toBe(0);
      expect(upstreamCalls).toBe(0);
    } finally {
      globalThis.fetch = origFetch;
      restoreBouncer();
    }
  });

  it("cancels oversized chunked request streams early with 413 and rejects oversized Content-Length before reading", { timeout: 30_000 }, async () => {
    fakeBouncer.reset();
    const restoreBouncer = fakeBouncer.install();
    const origFetch = globalThis.fetch;
    let upstreamCalls = 0;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const reqUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (reqUrl.startsWith("https://bounded.example.com/")) {
        upstreamCalls++;
        return Response.json({ ok: true });
      }
      return origFetch(input, init);
    }) as typeof fetch;

    try {
      const bouncerOrgId = "org_m3_bounded_stream";
      const owner = await signInMember("m3-bounded-owner", bouncerOrgId, ["member"]);
      const viewer = await signInMember("m3-bounded-viewer", bouncerOrgId, ["member"]);

      const createRes = await SELF.fetch(`${APP_ORIGIN}/api/console/databases`, {
        method: "POST",
        headers: { ...owner.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "M3 Bounded Stream DB" }),
      });
      expect(createRes.status).toBe(201);
      const dbMeta = (await createRes.json()) as { id: string; orgId: string };
      const db = env.DATABASE_DO.getByName(doNames.database(owner.orgId, dbMeta.id));

      await db.createRecord(
        owner.auth,
        "flamingo:apis",
        {
          name: "Bounded API",
          hosts: ["bounded.example.com"],
          paths: ["/v1/"],
          methods: ["POST"],
          auth: { type: "none" },
        },
        { id: "bounded-api" },
      );
      await db.rulesApply(owner.auth, {
        rules: `match /flamingo:apis/{api} {\n  allow invoke: if true;\n}\n`,
        indexes: [],
      });

      const proxyUrl = new URL(
        `${APP_ORIGIN}/v1/orgs/${encodeURIComponent(owner.orgId)}/dbs/${encodeURIComponent(dbMeta.id)}/apis/proxy/bounded.example.com/v1/upload`,
      );

      // 1. Oversized chunked stream (20 MiB total, no Content-Length) must be cancelled early with 413
      const oneMiB = 1024 * 1024;
      const totalChunks = 20;
      let chunksPulled = 0;
      let streamCancelled = false;
      const chunk = new Uint8Array(oneMiB);
      const oversizedStream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            if (chunksPulled >= totalChunks) {
              controller.close();
              return;
            }
            chunksPulled++;
            controller.enqueue(chunk);
          },
          cancel() {
            streamCancelled = true;
          },
        },
        { highWaterMark: 0 },
      );

      const chunkedReq = new Request(proxyUrl, {
        method: "POST",
        headers: { ...viewer.headers, "Content-Type": "application/octet-stream" },
        body: oversizedStream,
      });

      const chunkedRes = await handleApiRequest(chunkedReq, env, proxyUrl);
      expect(chunkedRes).not.toBeNull();
      expect(chunkedRes!.status).toBe(413);
      const chunkedErr = (await chunkedRes!.json()) as { error: { code: string } };
      expect(chunkedErr.error.code).toBe("ASSET_TOO_LARGE");
      expect(streamCancelled).toBe(true);
      expect(chunksPulled).toBeLessThan(totalChunks);
      expect(upstreamCalls).toBe(0);

      // 2. Oversized Content-Length header must be rejected with 413 without pulling any bytes
      let clBytesPulled = 0;
      const clStream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            clBytesPulled += 1024;
            controller.enqueue(new Uint8Array(1024));
          },
        },
        { highWaterMark: 0 },
      );
      const clReq = new Request(proxyUrl, {
        method: "POST",
        headers: {
          ...viewer.headers,
          "Content-Type": "application/octet-stream",
          "Content-Length": String(11 * oneMiB),
        },
        body: clStream,
      });
      const clRes = await handleApiRequest(clReq, env, proxyUrl);
      expect(clRes).not.toBeNull();
      expect(clRes!.status).toBe(413);
      const clErr = (await clRes!.json()) as { error: { code: string } };
      expect(clErr.error.code).toBe("ASSET_TOO_LARGE");
      expect(clBytesPulled).toBe(0);
      expect(upstreamCalls).toBe(0);
    } finally {
      globalThis.fetch = origFetch;
      restoreBouncer();
    }
  });
});
