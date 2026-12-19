import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { doNames, type AuthContext } from "@flamingo/protocol";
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
