import { SELF } from "cloudflare:test";
import { newHttpBatchRpcSession } from "capnweb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { doNames, EMBED_LIMITS, FLAMINGO_CLI_CLIENT_ID, type FlamingoRpcRootApi, type IdentityValue } from "@flamingo/protocol";
import type { Env } from "../src/env.ts";
import { deriveOrgId, deriveUserId } from "../src/identity-ids.ts";
import { verifyAssertion } from "../src/trusted-issuers/assertion.ts";
import { requireFlamingoSignIn, trustedIssuers } from "../src/trusted-issuers/issuers.ts";
import { env } from "./env.ts";
import { embedCredential, openEmbed, person } from "./embed-setup.ts";
import { APP_ORIGIN, BOUNCER_ISSUER } from "./fake-bouncer.ts";
import { deployTestSiteHttp } from "./git-site-helper.ts";
import {
  agentToken,
  callTool,
  EMBED_AUDIENCE,
  exchange,
  FakeIssuer,
  fakeIssuer,
  idsOf,
  ISSUER,
  TOKEN_AUDIENCE,
  type Vouched,
} from "./fake-issuer.ts";

let restore: () => void;
let nth = 0;

afterEach(() => {
  vi.useRealTimers();
  restore();
});

/** Only `Date` moves. */
function later(ms: number): void {
  vi.useFakeTimers({ now: Date.now() + ms, toFake: ["Date"] });
}

describe("ids", () => {
  beforeEach(() => void (restore = () => {}));

  // Issuers work out organization ids too: this is part of the contract (docs/auth-and-sessions.md).
  it("follow from the issuer's address and its own ids", async () => {
    expect(await deriveOrgId("https://d7.semistrict.com", "org|gh_org_42")).toBe("tnt_720a7b4e152f8ed98f18");
    expect(await deriveUserId("https://d7.semistrict.com", "gh:123")).toBe("usr_881ff47b00f8dac05655c4fe");
  });
});

describe("TRUSTED_ISSUERS", () => {
  beforeEach(() => void (restore = () => {}));

  it("takes https origins, and loopback ones for development, exactly as assertions name them", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const given = [
      "https://d7.semistrict.com", "http://localhost:8790", "http://127.0.0.1:1", // good
      "http://d7.semistrict.com", "https://x.example/", "https://x.example/path", "x.example", "", BOUNCER_ISSUER,
    ];
    const issuers = trustedIssuers({ TRUSTED_ISSUERS: given.join(" , ") } as Env);
    expect([...issuers]).toEqual(["https://d7.semistrict.com", "http://localhost:8790", "http://127.0.0.1:1"]);
    expect(log).toHaveBeenCalledTimes(5);
    log.mockRestore();
    expect(trustedIssuers({} as Env).size).toBe(0);
  });
});

describe("an assertion", () => {
  const who: Vouched = { sub: "gh:123", name: "Ada L", org: { id: "gh_org_42", name: "Acme", role: "member" } };
  let issuer: FakeIssuer;
  let trusting: Env;
  const verify = (assertion: unknown, audience = EMBED_AUDIENCE) => verifyAssertion(trusting, assertion, audience);

  beforeEach(() => {
    // An issuer nobody has asked for its keys yet.
    issuer = new FakeIssuer(`https://issuer-${++nth}.example`);
    trusting = { TRUSTED_ISSUERS: issuer.url } as Env;
    restore = issuer.install();
  });

  it("says who somebody is, and as whose member", async () => {
    expect(await verify(await issuer.assertion(who, EMBED_AUDIENCE, { claims: { picture: "https://x.example/a.png" } }))).toEqual({
      issuer: issuer.url,
      subject: "gh:123",
      userId: await deriveUserId(issuer.url, "gh:123"),
      name: "Ada L",
      orgId: await deriveOrgId(issuer.url, "org|gh_org_42"),
      orgName: "Acme",
      roles: ["member"],
      assertedAt: expect.any(Number),
      claims: { sub: "gh:123", name: "Ada L" },
    });
    const { name: _name, ...unnamed } = who;
    const admin = { ...unnamed, org: { id: "gh_org_42", role: "admin" as const } };
    expect(await verify(await issuer.assertion(admin, EMBED_AUDIENCE))).toMatchObject({
      name: null,
      orgName: null,
      roles: ["member", "admin"],
      claims: { sub: "gh:123" },
    });
    // One request for the keys served both.
    expect(issuer.keyRequests).toHaveLength(1);
  });

  it("is worth nothing from an issuer that is not listed, whose address is never asked", async () => {
    const stranger = new FakeIssuer("https://stranger.example");
    await expect(verify(await stranger.assertion(who, EMBED_AUDIENCE))).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    await expect(verify(await issuer.assertion(who, EMBED_AUDIENCE, { claims: { iss: `${issuer.url}/` } }))).rejects.toMatchObject({
      code: "UNAUTHENTICATED",
    });
    expect([...issuer.keyRequests, ...issuer.strays]).toEqual([]);
    // Nor by saying that it is another one.
    await expect(verify(await stranger.assertion(who, EMBED_AUDIENCE, { claims: { iss: issuer.url } }))).rejects.toMatchObject({
      code: "UNAUTHENTICATED",
    });
  });

  it("must be signed with one of the issuer's Ed25519 keys, by name", async () => {
    const { x } = await issuer.publicJwk();
    const secret = new TextEncoder().encode(x!.padEnd(64, "x"));
    const other = new FakeIssuer(issuer.url);
    const good = await issuer.assertion(who, EMBED_AUDIENCE);
    const [head, body, signature] = good.split(".") as [string, string, string];
    const unsigned = `${btoa(JSON.stringify({ alg: "none", typ: "JWT" })).replace(/=+$/, "")}.${body}.`;
    const raised = btoa(atob(body).replace('"role":"member"', '"role":"admin"')).replace(/=+$/, "");
    for (const forged of [
      await issuer.assertion(who, EMBED_AUDIENCE, { header: { alg: "HS256" }, key: secret }),
      await issuer.assertion(who, EMBED_AUDIENCE, { header: { kid: undefined } }),
      await issuer.assertion(who, EMBED_AUDIENCE, { header: { typ: "at+jwt" } }),
      await issuer.assertion(who, EMBED_AUDIENCE, { header: { typ: undefined } }),
      await other.assertion(who, EMBED_AUDIENCE),
      unsigned,
      `${head}.${raised}.${signature}`,
      `${head}.${body}`,
      "",
      "x".repeat(EMBED_LIMITS.assertionChars + 1),
      undefined,
      { assertion: good },
    ]) {
      await expect(verify(forged)).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    }
    expect((await verify(good)).subject).toBe("gh:123");
  });

  it("is for one use only, and says all that is needed", async () => {
    await expect(verify(await issuer.assertion(who, TOKEN_AUDIENCE))).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    await expect(verify(await issuer.assertion(who, EMBED_AUDIENCE), TOKEN_AUDIENCE)).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    for (const claims of [
      { aud: [EMBED_AUDIENCE, TOKEN_AUDIENCE] },
      { aud: "https://elsewhere.example/v1/embed" },
      { aud: undefined },
      { sub: undefined },
      { sub: "" },
      { sub: "x".repeat(257) },
      { exp: undefined },
      { iat: undefined },
      { org: undefined },
      { org: { name: "Acme", role: "admin" } },
      { org: { id: "gh_org_42", role: "owner" } },
      { org: { id: 42, role: "member" } },
    ]) {
      await expect(verify(await issuer.assertion(who, EMBED_AUDIENCE, { claims })), JSON.stringify(claims)).rejects.toMatchObject({
        code: "UNAUTHENTICATED",
      });
    }
  });

  it("lasts five minutes, give or take a minute between clocks", async () => {
    const now = Math.floor(Date.now() / 1000);
    const at = async (iat: number, exp = iat + 300) => verify(await issuer.assertion(who, EMBED_AUDIENCE, { claims: { iat, nbf: iat, exp } }));
    await at(now + 50);
    await at(now - 340);
    await expect(at(now + 90)).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    await expect(at(now - 370)).rejects.toMatchObject({ code: "TOKEN_EXPIRED" });
    // However long it says it is good for.
    await expect(at(now - 3_600, now + 3_600)).rejects.toMatchObject({ code: "TOKEN_EXPIRED" });
  });

  it("follows a change of keys, without being made to ask for them over and over", async () => {
    await verify(await issuer.assertion(who, EMBED_AUDIENCE));
    later(31_000);
    issuer.rotate();
    await verify(await issuer.assertion(who, EMBED_AUDIENCE));
    expect(issuer.keyRequests).toHaveLength(2);
    for (let i = 0; i < 10; i++) {
      const madeUp = await issuer.assertion(who, EMBED_AUDIENCE, { header: { kid: `made-up-${i}` } });
      await expect(verify(madeUp)).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    }
    expect(issuer.keyRequests).toHaveLength(2);
  });

  it("can't be judged while the issuer's keys can't be read, which is not asked too often either", async () => {
    const answers = [
      () => new Response("down", { status: 503 }),
      () => new Response(null, { status: 302, headers: { Location: "https://elsewhere.example/keys" } }),
      () => new Response("not JSON"),
      () => Response.json({ keys: "none" }),
      () => new Response("x".repeat(100_000)),
      () => { throw new TypeError("no network"); },
    ];
    const assertion = await issuer.assertion(who, EMBED_AUDIENCE);
    for (const answer of answers) {
      issuer.answer = answer;
      await expect(verify(assertion)).rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE", retryable: true });
    }
    issuer.answer = null;
    const asked = issuer.keyRequests.length;
    for (let i = 0; i < 5; i++) await expect(verify(assertion)).rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE" });
    expect(issuer.keyRequests).toHaveLength(asked);
    expect(issuer.strays).toEqual([]);
    later(31_000);
    await verify(assertion);
  });
});

describe("an agent with an assertion", () => {
  beforeEach(() => void (restore = fakeIssuer.install()));
  // Bouncer knows nothing of these people and organizations, and is never asked.
  afterEach(() => expect(fakeIssuer.strays).toEqual([]));

  const vouched = (name: string, role: "admin" | "member", org = `gh_org_agents_${nth}`): Vouched => ({
    sub: `gh:${name}_${nth}`,
    name,
    org: { id: org, name: "Acme", role },
  });
  beforeEach(() => void nth++);

  it("gets a short-lived token of the usual kind, and no way to refresh it", async () => {
    const ada = vouched("Ada", "member");
    const res = await exchange(await fakeIssuer.assertion(ada, TOKEN_AUDIENCE));
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const token = (await res.json()) as Record<string, unknown>;
    expect(token).toEqual({
      access_token: expect.stringMatching(/^flgo_tnt_/),
      token_type: "Bearer",
      expires_in: 900,
      scope: expect.stringContaining("data:write"),
    });
    expect(token.scope).not.toContain("org:manage");
    const metadata = await (await SELF.fetch(`${APP_ORIGIN}/.well-known/oauth-authorization-server`)).json<{ grant_types_supported: string[] }>();
    expect(metadata.grant_types_supported).toContain("urn:ietf:params:oauth:grant-type:jwt-bearer");

    await callTool(token.access_token as string, "org_inspect");
    later(15 * 60_000 + 1_000);
    await expect(callTool(token.access_token as string, "org_inspect")).rejects.toThrow("401");
  });

  it("gets none for a panel's assertion, or for none", async () => {
    const forPanels = await exchange(await fakeIssuer.assertion(vouched("Ada", "member"), EMBED_AUDIENCE));
    expect([forPanels.status, await forPanels.json()]).toMatchObject([401, { error: { code: "UNAUTHENTICATED" } }]);
    expect((await exchange("")).status).toBe(401);
    expect((await exchange("x".repeat(100_000))).status).toBeGreaterThanOrEqual(400);
  });

  it("builds in an organization nobody has seen before: a database, its rules, its page, a copy", async () => {
    const ada = vouched("Ada", "member");
    const { uid, orgId } = await idsOf(ada);
    const token = await agentToken(ada);
    const { id: databaseId } = await callTool<{ id: string }>(token, "database_manage", { action: "create", name: "Launch" });
    await deployTestSiteHttp(SELF.fetch.bind(SELF), {
      origin: APP_ORIGIN,
      orgId,
      databaseId,
      headers: { Authorization: `Bearer ${token}` },
      files: { "index.html": "<h1>Launch</h1>" },
    });
    const pageUrl = `${APP_ORIGIN}/sites/${orgId}/${databaseId}/`;
    await callTool(token, "rules_manage", {
      databaseId,
      action: "apply",
      bundle: {
        rules: `match /{path=**} { allow read: if request.auth.token.flamingo.org_member == true; }
match /notes/{id} { allow write: if request.auth.token.name == "Ada" && request.auth.token.sub == "${ada.sub}"; }`,
      },
    });
    const thread = { "X-Flamingo-Thread": "thread-1" };
    await callTool(token, "session_start", { databaseId, name: "Launch" }, thread);
    const operations = [{ op: "create", collection: "notes", id: "n1", data: { text: "Hi", by: { $identity: true } } }];
    await callTool(token, "records_mutate", { databaseId, operations }, thread);
    const copy = await callTool<{ database: { id: string } }>(token, "database_manage", { action: "clone", databaseId, name: "Again" });
    const overview = await callTool<{ orgId: string; name: string; databases: { id: string }[] }>(token, "org_inspect");
    expect(overview).toMatchObject({ orgId, name: "Acme" });
    expect(overview.databases.map(({ id }) => id).sort()).toEqual([databaseId, copy.database.id].sort());

    // The same person in a panel, a colleague there too, and the same person again in what they signed.
    const inPanel = await openEmbed(`${pageUrl}?flamingo_embed=1`, await embedCredential({ who: ada, uid, orgId }));
    expect(inPanel.opened?.config).toMatchObject({ viewer: { uid, name: "Ada" }, viewerIsOwner: true });
    const bob = await person(`gh:bob_${nth}`, ada.org.id);
    expect((await openEmbed(`${pageUrl}?flamingo_embed=1`, await embedCredential(bob))).opened?.config).toMatchObject({
      viewer: { uid: bob.uid },
      viewerIsOwner: false,
    });
    const db = newHttpBatchRpcSession<FlamingoRpcRootApi>(`${APP_ORIGIN}/rpc`).authenticate({ orgId, token }).database(databaseId);
    const note = await callTool<{ data: { by: IdentityValue } }>(token, "records_get", { databaseId, path: "notes/n1" });
    expect(await db.verifyIdentity(note.data.by, { path: "notes/n1", field: "by" })).toMatchObject({ valid: true, payload: { actorId: uid } });
  });

  it("is known by the names and has the role the app gave last", async () => {
    const [ada, bob] = [vouched("Ada", "admin"), vouched("Bob", "member")];
    const { orgId, uid } = await idsOf(ada);
    const bobs = await agentToken(bob);
    const { id: databaseId } = await callTool<{ id: string }>(bobs, "database_manage", { action: "create", name: "Bob's" });
    const manage = async (token: string) =>
      callTool(token, "rules_manage", { databaseId, action: "set_roles", principalId: uid, roles: ["reader"] });
    // An organization's admins act as owners of all its databases.
    const asAdmin = await agentToken(ada);
    const earlier = await fakeIssuer.assertion(ada, TOKEN_AUDIENCE);
    await manage(asAdmin);

    later(2_000);
    const lowered: Vouched = { sub: ada.sub, name: "Ada Lovelace", org: { id: ada.org.id, name: "Acme Ltd", role: "member" } };
    const token = await agentToken(lowered);
    await expect(manage(token)).rejects.toThrow(/FORBIDDEN_SCOPE|RULE_DENIED/);
    // Nor with a token from before, nor by having an earlier assertion taken again.
    await expect(manage(asAdmin)).rejects.toThrow(/FORBIDDEN_SCOPE|RULE_DENIED/);
    expect(await callTool(token, "org_inspect")).toMatchObject({ name: "Acme Ltd" });
    expect((await env.USER_DO.getByName(doNames.user(uid)).getUser())?.displayName).toBe("Ada Lovelace");
    expect(await env.ORG_DO.getByName(doNames.org(orgId)).getOrgSlug()).toBeNull();
    expect((await exchange(earlier)).status).toBe(200);
    await expect(manage(token)).rejects.toThrow(/FORBIDDEN_SCOPE|RULE_DENIED/);

    later(2_000);
    await manage(await agentToken(ada));
  });

  it("is told plainly what takes a Flamingo sign-in", async () => {
    const token = await agentToken(vouched("Ada", "admin"));
    const { id: databaseId } = await callTool<{ id: string }>(token, "database_manage", { action: "create", name: "Launch" });
    const oauth = { hosts: ["api.example.com"], auth: { type: "connection", name: "github" } };
    for (const [tool, args] of [
      ["org_inspect", { section: "connections" }],
      ["apis_manage", { databaseId, action: "install", id: "example", api: oauth }],
      ["apis_manage", { databaseId, action: "request_secret", path: "notes/n1", field: "key" }],
      ["connections_connect", { databaseId, api: "example" }],
    ] as const) {
      await expect(callTool(token, tool, args), tool).rejects.toThrow(
        /"code":\s*"FORBIDDEN_SCOPE"[^]*is not available to organizations that come from d7\.semistrict\.com/,
      );
    }
    expect(() => requireFlamingoSignIn(env, { issuer: BOUNCER_ISSUER }, "x")).not.toThrow();
    expect(() => requireFlamingoSignIn(env, { issuer: ISSUER }, "Connecting")).toThrow("Connecting is not available");
  });

  it("can't be turned into access that outlasts it", async () => {
    const ada = vouched("Ada", "admin");
    const token = await agentToken(ada);
    const { orgId } = await idsOf(ada);
    const post = (path: string, body: object, bearer?: string) =>
      SELF.fetch(`${APP_ORIGIN}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json", ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
        body: JSON.stringify(body),
      });
    const redirect_uri = "http://127.0.0.1/callback";
    const client = await (await post("/oauth/register", { org_id: orgId, client_name: "Mine", redirect_uris: [redirect_uri] })).json<{ client_id: string }>();
    const authorize = { org_id: orgId, client_id: client.client_id, redirect_uri, code_challenge: "a".repeat(43), code_challenge_method: "S256" };
    const device = await (await post("/oauth/device_authorization", { client_id: FLAMINGO_CLI_CLIENT_ID })).json<{ user_code: string }>();
    for (const [path, body] of [
      ["/oauth/authorize", authorize],
      ["/oauth/device/approve", { user_code: device.user_code }],
    ] as const) {
      const refused = await post(path, body, token);
      expect(refused.status, path).toBe(403);
      expect(await refused.text(), path).toContain("is not available to organizations that come from d7.semistrict.com");
    }
  });

  it("is slowed down when it keeps asking", async () => {
    const assertion = await fakeIssuer.assertion(vouched("Loop", "member"), TOKEN_AUDIENCE);
    const statuses = await Promise.all(Array.from({ length: 125 }, async () => (await exchange(assertion)).status));
    expect(statuses.filter((status) => status === 200)).toHaveLength(120);
    expect(statuses.filter((status) => status === 429)).toHaveLength(5);
  });
});
