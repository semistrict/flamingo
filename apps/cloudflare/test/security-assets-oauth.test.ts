import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { MAX_PROXY_ASSET_BYTES, type AssetIntentResponse, type RecordEnvelope } from "@flamingo/protocol";
import { readBoundedBytes } from "../src/http.ts";
import { APP_ORIGIN, fakeBouncer, sessionCookieFrom } from "./fake-bouncer.ts";
import { ORIGIN, setupOrg, type DbStub } from "./encryption-helpers.ts";

const enc = new TextEncoder();
const absolute = (url: string) => (url.startsWith("/") ? `${ORIGIN}${url}` : url);

async function pkceS256(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(verifier));
  let bin = "";
  for (const b of new Uint8Array(digest)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function signInWithFakeBouncer(opts: { sub: string; orgId: string; orgName: string; name: string }) {
  fakeBouncer.reset();
  const idToken = fakeBouncer.signIdToken({
    sub: opts.sub,
    name: opts.name,
    preferred_username: opts.sub,
    org_id: opts.orgId,
    org_name: opts.orgName,
    role: "admin",
    roles: ["admin"],
  });
  const accessToken = fakeBouncer.issueOpaqueAccessToken({
    sub: opts.sub,
    org_id: opts.orgId,
    org_name: opts.orgName,
    role: "admin",
    roles: ["admin"],
    scope: "openid org:read data:read data:write",
  });
  fakeBouncer.userTokens = {
    access_token: accessToken,
    id_token: idToken,
    token_type: "Bearer",
    expires_in: 3600,
    scope: "openid org:read data:read data:write",
  };
  const restore = fakeBouncer.install();
  try {
    const loginRes = await SELF.fetch(`${APP_ORIGIN}/auth/login?return_to=/`, { redirect: "manual" });
    expect(loginRes.status).toBe(302);
    const location = new URL(loginRes.headers.get("Location")!);
    const state = location.searchParams.get("state")!;
    const txCookie = loginRes.headers.get("Set-Cookie")!.split(";")[0]!;

    const cbRes = await SELF.fetch(
      `${APP_ORIGIN}/auth/callback?code=bnc_code_sec&state=${encodeURIComponent(state)}`,
      { headers: { Cookie: txCookie }, redirect: "manual" },
    );
    expect(cbRes.status).toBe(302);
    const cookie = sessionCookieFrom(cbRes)!;
    expect(cookie).toBeTruthy();

    const meRes = await SELF.fetch(`${APP_ORIGIN}/auth/me`, { headers: { Cookie: cookie } });
    expect(meRes.status).toBe(200);
    const me = (await meRes.json()) as { authenticated: boolean; org: { orgId: string } };
    expect(me.authenticated).toBe(true);
    return { cookie, orgId: me.org.orgId, restore };
  } catch (err) {
    restore();
    throw err;
  }
}

async function readExpandedAssetUrl(
  dbStub: DbStub,
  owner: Awaited<ReturnType<typeof setupOrg>>["owner"],
  path: string,
  field: string,
): Promise<string> {
  const rec = (await dbStub.getRecord(owner, path)) as unknown as RecordEnvelope;
  const asset = rec.data[field] as { url?: string };
  expect(typeof asset.url).toBe("string");
  return absolute(asset.url!);
}

describe("Wave 31B — H1: Asset download sandbox & Content-Disposition hardening", () => {
  it("sandboxes and forces attachment download for text/html uploaded via proxy upload", async () => {
    const org = await setupOrg("h1-html");
    const { databaseId, dbStub } = await org.createDatabase("h1-html");

    const uploadRes = await SELF.fetch(
      `${ORIGIN}/v1/orgs/${org.orgId}/sites/${databaseId}/assets/upload?filename=evil.html`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${org.accessToken}`,
          "Content-Type": "text/html; charset=utf-8",
        },
        body: "<script>window.pwned=1</script>",
      },
    );
    expect(uploadRes.status).toBe(201);
    const { assetId } = (await uploadRes.json()) as { assetId: string };

    await dbStub.createRecord(org.owner, "uploads", { doc: { $asset: assetId } }, { id: "html1" });
    const url = await readExpandedAssetUrl(dbStub, org.owner, "uploads/html1", "doc");

    for (const method of ["GET", "HEAD"] as const) {
      const res = await SELF.fetch(url, { method });
      expect(res.status, method).toBe(200);
      const csp = res.headers.get("Content-Security-Policy") ?? "";
      expect(csp, method).toContain("sandbox");
      expect(csp, method).toContain("default-src 'none'");
      expect(res.headers.get("Content-Disposition") ?? "", method).toMatch(/^attachment\b/i);
      expect(res.headers.get("X-Content-Type-Options"), method).toBe("nosniff");
      expect(res.headers.get("Cross-Origin-Resource-Policy"), method).toBe("cross-origin");
    }
  });

  it("sandboxes and forces attachment download for image/svg+xml uploaded via upload intent PUT", async () => {
    const org = await setupOrg("h1-svg");
    const { dbStub } = await org.createDatabase("h1-svg");
    const svgBytes = enc.encode('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>');

    const intent = (await dbStub.createAssetIntent(org.owner, {
      filename: "evil.svg",
      mimeType: "image/svg+xml",
      sizeBytes: svgBytes.byteLength,
    })) as AssetIntentResponse;
    const put = await SELF.fetch(absolute(intent.uploadUrl!), {
      method: "PUT",
      headers: intent.uploadHeaders,
      body: svgBytes,
    });
    expect(put.status).toBe(200);

    await dbStub.createRecord(org.owner, "uploads", { icon: { $asset: intent.assetId } }, { id: "svg1" });
    const url = await readExpandedAssetUrl(dbStub, org.owner, "uploads/svg1", "icon");

    const res = await SELF.fetch(url);
    expect(res.status).toBe(200);
    const csp = res.headers.get("Content-Security-Policy") ?? "";
    expect(csp).toContain("sandbox");
    expect(csp).toContain("default-src 'none'");
    expect(res.headers.get("Content-Disposition") ?? "").toMatch(/^attachment\b/i);
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
  });

  it("keeps safe raster image/png inline while still applying sandbox CSP and nosniff", async () => {
    const org = await setupOrg("h1-png");
    const { databaseId, dbStub } = await org.createDatabase("h1-png");
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

    const uploadRes = await SELF.fetch(
      `${ORIGIN}/v1/orgs/${org.orgId}/sites/${databaseId}/assets/upload?filename=pic.png`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${org.accessToken}`,
          "Content-Type": "image/png",
        },
        body: pngBytes,
      },
    );
    expect(uploadRes.status).toBe(201);
    const { assetId } = (await uploadRes.json()) as { assetId: string };

    await dbStub.createRecord(org.owner, "uploads", { photo: { $asset: assetId } }, { id: "png1" });
    const url = await readExpandedAssetUrl(dbStub, org.owner, "uploads/png1", "photo");

    const res = await SELF.fetch(url);
    expect(res.status).toBe(200);
    const csp = res.headers.get("Content-Security-Policy") ?? "";
    expect(csp).toContain("sandbox");
    expect(csp).toContain("default-src 'none'");
    expect(res.headers.get("Content-Disposition")).toBeNull();
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Cross-Origin-Resource-Policy")).toBe("cross-origin");
  });

  it("downgrades comma-smuggled Content-Type (image/png;x=,text/html) and forces attachment on PDFs", async () => {
    const org = await setupOrg("h1-smuggle-pdf");
    const { databaseId, dbStub } = await org.createDatabase("h1-smuggle-pdf");

    const smuggledRes = await SELF.fetch(
      `${ORIGIN}/v1/orgs/${org.orgId}/sites/${databaseId}/assets/upload?filename=phish.png`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${org.accessToken}`,
          "Content-Type": "image/png;x=,text/html",
        },
        body: "<h1>fake login</h1>",
      },
    );
    expect(smuggledRes.status).toBe(201);
    const { assetId: smuggledId } = (await smuggledRes.json()) as { assetId: string };

    const pdfRes = await SELF.fetch(
      `${ORIGIN}/v1/orgs/${org.orgId}/sites/${databaseId}/assets/upload?filename=report.pdf`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${org.accessToken}`,
          "Content-Type": "application/pdf",
        },
        body: "%PDF-1.4\n",
      },
    );
    expect(pdfRes.status).toBe(201);
    const { assetId: pdfId } = (await pdfRes.json()) as { assetId: string };

    await dbStub.createRecord(
      org.owner,
      "uploads",
      { smuggled: { $asset: smuggledId }, pdf: { $asset: pdfId } },
      { id: "pair1" },
    );

    const smuggledUrl = await readExpandedAssetUrl(dbStub, org.owner, "uploads/pair1", "smuggled");
    const smuggledGet = await SELF.fetch(smuggledUrl);
    expect(smuggledGet.status).toBe(200);
    expect(smuggledGet.headers.get("Content-Type")).toBe("application/octet-stream");
    expect(smuggledGet.headers.get("Content-Disposition") ?? "").toMatch(/^attachment\b/i);
    expect(smuggledGet.headers.get("Content-Security-Policy") ?? "").toContain("sandbox");

    const pdfUrl = await readExpandedAssetUrl(dbStub, org.owner, "uploads/pair1", "pdf");
    const pdfGet = await SELF.fetch(pdfUrl);
    expect(pdfGet.status).toBe(200);
    expect(pdfGet.headers.get("Content-Type")).toBe("application/pdf");
    expect(pdfGet.headers.get("Content-Disposition") ?? "").toMatch(/^attachment\b/i);
    expect(pdfGet.headers.get("Content-Security-Policy") ?? "").toContain("sandbox");
  });
});

describe("Wave 31B — M1: OAuth /register, /authorize CSRF, scope intersection, and consent transparency", () => {
  it("rejects dangerous redirect_uris and wildcard scope on POST /oauth/register while allowing HTTPS and loopback HTTP", async () => {
    const org = await setupOrg("m1-register");

    for (const badUri of [
      "javascript:alert(1)",
      "data:text/html,x",
      "http://evil.example/cb",
      "file:///etc/passwd",
      "vbscript:msgbox(1)",
    ]) {
      const res = await SELF.fetch(`${ORIGIN}/oauth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          org_id: org.orgId,
          client_name: "Evil Client",
          redirect_uris: [badUri],
        }),
      });
      expect(res.status, badUri).toBe(400);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code, badUri).toBe("INVALID_QUERY");
    }

    const wildcardScopeRes = await SELF.fetch(`${ORIGIN}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        org_id: org.orgId,
        client_name: "Wildcard Client",
        redirect_uris: ["https://app.example/cb"],
        scope: "*",
      }),
    });
    expect(wildcardScopeRes.status).toBe(400);
    expect(((await wildcardScopeRes.json()) as { error: { code: string } }).error.code).toBe("INVALID_QUERY");

    const goodRes = await SELF.fetch(`${ORIGIN}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        org_id: org.orgId,
        client_name: "Trusted Client",
        redirect_uris: ["http://127.0.0.1:8787/cb", "https://app.example/cb"],
        scope: "org:read data:read",
      }),
    });
    expect(goodRes.status).toBe(201);
    const created = (await goodRes.json()) as { client_id: string; scope: string; redirect_uris: string[] };
    expect(created.client_id.startsWith("clt_")).toBe(true);
    expect(created.scope).toBe("org:read data:read");
    expect(created.redirect_uris).toEqual(["http://127.0.0.1:8787/cb", "https://app.example/cb"]);
  });

  it("blocks cross-origin/same-site cookie CSRF on POST /oauth/authorize, enforces scope intersection, and shows client name + redirect origin on GET /oauth/authorize", async () => {
    const signedIn = await signInWithFakeBouncer({
      sub: "usr_oauth_csrf_1",
      orgId: "org_oauth_csrf",
      orgName: "OAuth Security Org",
      name: "Alice Security",
    });

    try {
      const regRes = await SELF.fetch(`${APP_ORIGIN}/oauth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          org_id: signedIn.orgId,
          client_name: "Acme MCP Assistant",
          redirect_uris: ["https://app.example/callback", "http://127.0.0.1:8787/cb"],
          scope: "org:read data:read",
        }),
      });
      expect(regRes.status).toBe(201);
      const client = (await regRes.json()) as { client_id: string };

      const codeVerifier = "flamingo_wave31b_pkce_verifier_secret_value_0123456789";
      const codeChallenge = await pkceS256(codeVerifier);

      // 1. Consent page SSR transparency: displays registered client_name AND redirect origin
      const consentUrl =
        `${APP_ORIGIN}/oauth/authorize?org_id=${encodeURIComponent(signedIn.orgId)}` +
        `&client_id=${encodeURIComponent(client.client_id)}` +
        `&redirect_uri=${encodeURIComponent("https://app.example/callback")}` +
        `&scope=${encodeURIComponent("org:read data:read")}` +
        `&code_challenge=${encodeURIComponent(codeChallenge)}` +
        `&code_challenge_method=S256`;
      const consentRes = await SELF.fetch(consentUrl, {
        headers: { Cookie: signedIn.cookie },
      });
      expect(consentRes.status).toBe(200);
      const consentHtml = await consentRes.text();
      expect(consentHtml).toContain("Acme MCP Assistant");
      expect(consentHtml).toContain("https://app.example");

      const basePayload = {
        org_id: signedIn.orgId,
        client_id: client.client_id,
        redirect_uri: "https://app.example/callback",
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
        scope: "org:read",
        state: "st_1",
      };

      // 2. Cross-origin CSRF with session cookie -> 403 FORBIDDEN_SCOPE
      const evilOriginRes = await SELF.fetch(`${APP_ORIGIN}/oauth/authorize`, {
        method: "POST",
        headers: {
          Cookie: signedIn.cookie,
          Origin: "https://evil.example",
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(basePayload),
      });
      expect(evilOriginRes.status).toBe(403);
      expect(((await evilOriginRes.json()) as { error: { code: string } }).error.code).toBe("FORBIDDEN_SCOPE");

      // 3. Same-site subdomain CSRF with session cookie -> 403 FORBIDDEN_SCOPE
      const sameSiteRes = await SELF.fetch(`${APP_ORIGIN}/oauth/authorize`, {
        method: "POST",
        headers: {
          Cookie: signedIn.cookie,
          Origin: "https://sub.flamingo.test",
          "Sec-Fetch-Site": "same-site",
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(basePayload),
      });
      expect(sameSiteRes.status).toBe(403);
      expect(((await sameSiteRes.json()) as { error: { code: string } }).error.code).toBe("FORBIDDEN_SCOPE");

      // 4. Missing Origin & Sec-Fetch-Site with session cookie -> 403 FORBIDDEN_SCOPE
      const missingOriginRes = await SELF.fetch(`${APP_ORIGIN}/oauth/authorize`, {
        method: "POST",
        headers: {
          Cookie: signedIn.cookie,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(basePayload),
      });
      expect(missingOriginRes.status).toBe(403);
      expect(((await missingOriginRes.json()) as { error: { code: string } }).error.code).toBe("FORBIDDEN_SCOPE");

      // 5. Same-origin POST with scope="*" -> rejected with 403 FORBIDDEN_SCOPE
      const wildcardRes = await SELF.fetch(`${APP_ORIGIN}/oauth/authorize`, {
        method: "POST",
        headers: {
          Cookie: signedIn.cookie,
          Origin: APP_ORIGIN,
          "Sec-Fetch-Site": "same-origin",
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({ ...basePayload, scope: "*" }),
      });
      expect(wildcardRes.status).toBe(403);
      expect(((await wildcardRes.json()) as { error: { code: string } }).error.code).toBe("FORBIDDEN_SCOPE");

      // 6. Same-origin POST with scope="org:read * site:manage" -> intersected to "org:read" (subset of client's registered scopes, never "*")
      const mixedRes = await SELF.fetch(`${APP_ORIGIN}/oauth/authorize`, {
        method: "POST",
        headers: {
          Cookie: signedIn.cookie,
          Origin: APP_ORIGIN,
          "Sec-Fetch-Site": "same-origin",
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({ ...basePayload, scope: "org:read * site:manage" }),
      });
      expect(mixedRes.status).toBe(200);
      const { code } = (await mixedRes.json()) as { code: string };

      const exchangeRes = await SELF.fetch(`${APP_ORIGIN}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          org_id: signedIn.orgId,
          client_id: client.client_id,
          redirect_uri: "https://app.example/callback",
          code,
          code_verifier: codeVerifier,
        }),
      });
      expect(exchangeRes.status).toBe(200);
      const tokenBody = (await exchangeRes.json()) as { access_token: string; scope: string };
      expect(tokenBody.scope).toBe("org:read");
      expect(tokenBody.scope).not.toContain("*");
      expect(tokenBody.scope).not.toContain("site:manage");
    } finally {
      signedIn.restore();
    }
  });
});

describe("Wave 31B — M3: Bounded streaming proxy asset upload", () => {
  it("readBoundedBytes accepts limit-1 bytes and rejects at limit without reading remaining chunks", async () => {
    const limit = 1024;
    // Exact limit - 1 bytes -> accepted
    const okStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(500).fill(0x41));
        controller.enqueue(new Uint8Array(limit - 1 - 500).fill(0x42));
        controller.close();
      },
    });
    const okBytes = await readBoundedBytes(okStream, limit);
    expect(okBytes).not.toBeNull();
    expect(okBytes!.byteLength).toBe(limit - 1);

    // Reaching limit cancels early without pulling remaining chunks
    let pulledChunks = 0;
    const overStream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulledChunks += 1;
          if (pulledChunks > 20) {
            controller.close();
            return;
          }
          controller.enqueue(new Uint8Array(256).fill(pulledChunks));
        },
      },
      new CountQueuingStrategy({ highWaterMark: 1 }),
    );
    const overBytes = await readBoundedBytes(overStream, limit);
    expect(overBytes).toBeNull();
    // 4 chunks = 1024 bytes reaches limit; even with 1 HWM prefetch, far fewer than 20 chunks pulled
    expect(pulledChunks).toBeLessThanOrEqual(5);
  });

  it("cancels chunked proxy upload without Content-Length early with 413 ASSET_TOO_LARGE before buffering 4 MiB", async () => {
    const org = await setupOrg("m3-bounded-upload");
    const { databaseId } = await org.createDatabase("m3-bounded-upload");

    const chunkSize = 64 * 1024; // 64 KiB
    const totalChunks = 64; // 4 MiB total
    let pulledBytes = 0;
    let chunksSent = 0;

    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (chunksSent >= totalChunks) {
            controller.close();
            return;
          }
          chunksSent += 1;
          pulledBytes += chunkSize;
          controller.enqueue(new Uint8Array(chunkSize));
        },
      },
      new CountQueuingStrategy({ highWaterMark: 1 }),
    );

    const res = await SELF.fetch(
      `${ORIGIN}/v1/orgs/${org.orgId}/sites/${databaseId}/assets/upload?filename=big.bin`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${org.accessToken}`,
          "Content-Type": "application/octet-stream",
        },
        body: stream,
        duplex: "half",
      } as RequestInit,
    );

    expect(res.status).toBe(413);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("ASSET_TOO_LARGE");
    expect(MAX_PROXY_ASSET_BYTES).toBe(1024 * 1024);
    expect(pulledBytes).toBeLessThan(1.5 * 1024 * 1024);
  });
});
