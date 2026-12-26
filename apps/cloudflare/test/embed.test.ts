import { runInDurableObject, SELF } from "cloudflare:test";
import { newHttpBatchRpcSession, newWebSocketRpcSession } from "capnweb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  doNames,
  EMBED_CREDENTIAL_HEADER,
  type FlamingoRpcRootApi,
  type LiveQueryServerFrame,
} from "@flamingo/protocol";
import { EMBED_GRANT_TTL_MS } from "../src/embed/grants.ts";
import { env } from "./env.ts";
import {
  createPanel,
  databaseOwner,
  embedCredential,
  HOST,
  openEmbed,
  person,
  post,
  requestGrant,
  type Person,
} from "./embed-setup.ts";
import { APP_ORIGIN } from "./fake-bouncer.ts";
import { agentToken, callTool, fakeIssuer, TOKEN_AUDIENCE } from "./fake-issuer.ts";
import { applyTestRulesDo, deployTestConfigDo, deployTestSiteDo } from "./git-site-helper.ts";

let restore: () => void;
let nth = 0;

beforeEach(() => {
  restore = fakeIssuer.install();
});

afterEach(() => {
  vi.useRealTimers();
  restore();
  // Bouncer knows nothing of these people and organizations, and is never asked.
  expect(fakeIssuer.strays).toEqual([]);
});

/** An owner, a member who does not own the panel, and the panel. */
async function setup() {
  const org = `gh_org_embed_${++nth}`;
  const owner = await person(`gh:owner_${nth}`, org);
  const reader = await person(`gh:reader_${nth}`, org);
  return { org, owner, reader, panel: await createPanel(owner) };
}

/** Everything goes by the clock: only `Date` moves. */
function later(ms: number): void {
  vi.useFakeTimers({ now: Date.now() + ms, toFake: ["Date"] });
}

function rpc() {
  return newHttpBatchRpcSession<FlamingoRpcRootApi>(`${APP_ORIGIN}/rpc`);
}

/** A connection that stays open, as an embedded page's shell has. */
function connectRpc() {
  const { 0: client, 1: server } = new WebSocketPair();
  void SELF.fetch(`${APP_ORIGIN}/rpc`, { headers: { Upgrade: "websocket", Origin: APP_ORIGIN } }).then((res) => {
    const ws = res.webSocket!;
    ws.accept();
    server.accept();
    ws.addEventListener("message", ({ data }) => server.send(data));
    server.addEventListener("message", ({ data }) => ws.send(data));
  });
  client.accept();
  return newWebSocketRpcSession<FlamingoRpcRootApi>(client as unknown as WebSocket);
}

describe("the embed document", () => {
  it("is the same for everyone and every page, and may be framed by any app", async () => {
    const { owner, panel } = await setup();
    const [signedOut, signedIn, missing] = await Promise.all([
      SELF.fetch(panel.url),
      SELF.fetch(panel.url, { headers: { Authorization: `Bearer ${panel.token}`, Cookie: "__Host-bouncer_session=x" } }),
      SELF.fetch(`${APP_ORIGIN}/sites/${owner.orgId}/db_missing/?flamingo_embed=1`),
    ]);
    const html = await signedOut.text();
    expect(await signedIn.text()).toBe(html);
    expect(await missing.text()).toBe(html);
    expect(signedIn.headers.getSetCookie()).toEqual([]);
    expect(html).not.toContain(panel.id);
    expect(html).toContain(`data-flamingo-organization="${owner.orgId}"`);
    expect(html).toContain("/__flamingo/embed.js?v=");
    const ancestors = /frame-ancestors ([^;]+)/.exec(signedOut.headers.get("Content-Security-Policy")!)![1];
    expect(ancestors).toBe("http: https: dockyard7: dockyard7-dev:");
    expect(signedOut.headers.get("X-Frame-Options")).toBeNull();
  });

  it("leaves the normal shell framable by Flamingo only", async () => {
    const { panel } = await setup();
    const res = await SELF.fetch(panel.url.replace("?flamingo_embed=1", ""), {
      headers: { Authorization: `Bearer ${panel.token}` },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'self'");
  });
});

describe("the grant for an app's word", () => {
  it("is what a page needs, whatever else comes along", async () => {
    const { owner, panel } = await setup();
    const bearer = { Authorization: `Bearer ${panel.token}` };
    expect(await openEmbed(panel.url, null, bearer)).toMatchObject({ status: 401, code: "UNAUTHENTICATED" });
    expect(await openEmbed(panel.url, "flgembed.made.up.x", bearer)).toMatchObject({ code: "UNAUTHENTICATED" });
    await expect(
      Promise.resolve(rpc().embeddedSite({ orgId: owner.orgId, siteId: panel.id, credential: "" }).database().query({ collection: "x" })),
    ).rejects.toThrow("UNAUTHENTICATED");
  });

  it("lasts a quarter of an hour, and is for the page's organization only", async () => {
    const { reader } = await setup();
    const res = await requestGrant(reader);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(await res.json()).toEqual({ grant: expect.any(String), expiresIn: 900, uid: reader.uid });

    const elsewhere = await person("gh:stranger", `gh_org_new_${nth}`);
    for (const organization of [reader.orgId, "org_00000000000000000000", "acme", 7, null]) {
      const refused = await requestGrant(elsewhere, { organization });
      expect(refused.status).toBe(403);
      expect(await refused.json()).toMatchObject({ error: { code: "ORG_MISMATCH" } });
    }
    // Nothing was made for them on the way.
    const made = await runInDurableObject(env.ORG_DO.getByName(doNames.org(elsewhere.orgId)), (_org, state) =>
      state.storage.sql.exec("SELECT org_id FROM _org_meta").toArray(),
    );
    expect(made).toEqual([]);
  });

  it("is not given for an agent's assertion, a bad request, or an app without an origin", async () => {
    const { reader } = await setup();
    const forAgents = await requestGrant(reader, { audience: TOKEN_AUDIENCE });
    expect([forAgents.status, await forAgents.json()]).toMatchObject([401, { error: { code: "UNAUTHENTICATED" } }]);
    for (const origin of ["null", "file://", "https://a.example/path", "javascript:alert(1)", null, 7]) {
      expect((await requestGrant(reader, { origin })).status).toBe(400);
    }
    expect((await post("/v1/embed/grant", "text")).status).toBe(400);
    expect((await post("/v1/embed/grant", { assertion: "x".repeat(20_000) })).status).toBe(400);
    expect((await SELF.fetch(`${APP_ORIGIN}/v1/embed/grant`)).status).toBe(404);
  });

  it("is given on the origins Dockyard 7 runs on", async () => {
    const { reader, panel } = await setup();
    for (const origin of ["http://localhost:5733", "http://127.0.0.1:3773", "http://studio.lan:3773", "dockyard7://app", "dockyard7-dev://app"]) {
      const { opened } = await openEmbed(panel.url, await embedCredential(reader, origin));
      expect(opened?.config.viewer.uid).toBe(reader.uid);
    }
  });
});

describe("an embed grant", () => {
  it("opens the page as its viewer, with their own rights, in a frame the app may contain", async () => {
    const { owner, reader, panel } = await setup();
    const credential = await embedCredential(reader);
    const { opened } = await openEmbed(panel.url, credential);
    expect(opened).toMatchObject({
      title: "Panel",
      route: "",
      config: {
        databaseId: panel.id,
        viewer: { uid: reader.uid, name: reader.who.name },
        viewerIsOwner: false,
        chrome: false,
      },
    });
    const page = await SELF.fetch(`${APP_ORIGIN}${opened!.sandboxUrl}`);
    expect(page.headers.get("Content-Security-Policy")).toContain("frame-ancestors http: https:");
    expect(await page.text()).toContain("<h1>Hi</h1>");

    const site = { orgId: owner.orgId, siteId: panel.id, credential };
    // Default rules: members read, only owners write.
    await expect(Promise.resolve(rpc().embeddedSite(site).database().create("notes", { a: 1 }))).rejects.toThrow("RULE_DENIED");
    const asOwner = { ...site, credential: await embedCredential(owner) };
    const note = await rpc().embeddedSite(asOwner).database().create("notes", { a: 1 });
    expect((await rpc().embeddedSite(site).database().get(note.path))?.data).toEqual({ a: 1 });
  });

  it("opens the page of an app in built-in React", async () => {
    const { reader, panel } = await setup();
    await deployTestSiteDo(panel.db, panel.auth, { "assets/app.js": "" }, { settings: { app: { entry: "assets/app.js", modules: ["assets/app.js"], styles: [] } } });
    const { opened } = await openEmbed(panel.url.replace("/?", "/tasks/42?"), await embedCredential(reader));
    expect(opened).toMatchObject({ route: "tasks/42", config: { chrome: false } });
    const html = await (await SELF.fetch(`${APP_ORIGIN}${opened!.sandboxUrl}`)).text();
    expect(html).toContain('<script type="importmap">');
    expect(html).toMatch(/import App from "\/sandbox\/[^/"]+\/assets\/app\.js";/);
  });

  it("does nothing outside embeds: not the Console, the API, MCP, or the normal page", async () => {
    const { owner, panel } = await setup();
    const credential = await embedCredential(owner);
    const bearer = { Authorization: `Bearer ${credential}` };
    const statuses = await Promise.all([
      post("/api/console/sites", { name: "x" }, { ...bearer, Origin: APP_ORIGIN, [EMBED_CREDENTIAL_HEADER]: credential }),
      post(`/v1/orgs/${owner.orgId}/sites/${panel.id}/assets/upload?filename=a.txt`, "text", bearer),
      post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" }, bearer),
    ]).then((all) => all.map((res) => res.status));
    expect(statuses).toEqual([401, 401, 401]);
    await expect(Promise.resolve(rpc().authenticate({ orgId: owner.orgId, token: credential }).overview())).rejects.toThrow();
  });

  it("is only good for the app, the organization and the time it was given for", async () => {
    const { reader, panel } = await setup();
    const credential = await embedCredential(reader);
    const [prefix] = credential.split(encodeURIComponent(HOST));
    const replayed = `${prefix}${encodeURIComponent("https://evil.example")}`;
    expect(await openEmbed(panel.url, replayed)).toMatchObject({ code: "UNAUTHENTICATED" });

    const other = await setup();
    expect(await openEmbed(other.panel.url, credential)).toMatchObject({ code: "ORG_MISMATCH" });

    later(EMBED_GRANT_TTL_MS + 1_000);
    expect(await openEmbed(panel.url, credential)).toMatchObject({ code: "TOKEN_EXPIRED" });
  });

  it("has no more rights than the app last gave its viewer", async () => {
    const { org, reader, panel } = await setup();
    const promoted = await person(reader.who.sub, org, "admin");
    const asAdmin = await embedCredential(promoted);
    expect((await openEmbed(panel.url, asAdmin)).opened?.config.viewerIsOwner).toBe(true);
    later(2_000);
    await embedCredential(reader);
    // The grant from before says so too: roles are looked up, never carried along.
    expect((await openEmbed(panel.url, asAdmin)).opened?.config.viewerIsOwner).toBe(false);
  });

  it("is taken over by the next one in a page that is open, for the same viewer only", async () => {
    const { owner, reader, panel } = await setup();
    const site = { orgId: owner.orgId, siteId: panel.id };
    const embedded = await connectRpc().embeddedSite({ ...site, credential: await embedCredential(reader) });
    const database = await embedded.database();
    await expect(Promise.resolve(embedded.renew(await embedCredential(owner)))).rejects.toThrow("another viewer");
    await expect(Promise.resolve(embedded.renew("flgembed.made.up.x"))).rejects.toThrow("UNAUTHENTICATED");
    expect((await database.query({ collection: "notes" })).records).toEqual([]);

    later(EMBED_GRANT_TTL_MS - 1_000);
    const next = await embedCredential(reader);
    later(2_000);
    await expect(Promise.resolve(database.query({ collection: "notes" }))).rejects.toThrow("TOKEN_EXPIRED");
    // Without waiting for the renewal's answer.
    const renewed = embedded.renew(next);
    expect((await database.query({ collection: "notes" })).records).toEqual([]);
    await renewed;
  });

  it("tells a missing page from one that is not the viewer's", async () => {
    const { reader, panel } = await setup();
    const credential = await embedCredential(reader);
    expect(await openEmbed(panel.url.replace("/?", "/nowhere?"), credential)).toMatchObject({ status: 404, code: "NOT_FOUND" });
    expect(await openEmbed(`${APP_ORIGIN}/elsewhere`, credential)).toMatchObject({ code: "NOT_FOUND" });
    expect(await openEmbed("https://evil.example/", credential)).toMatchObject({ code: "NOT_FOUND" });
    await env.MEMBER_DO.getByName(doNames.member(reader.orgId, reader.uid)).upsertMember({
      orgId: reader.orgId,
      principalId: reader.uid,
      principalType: "user",
      roles: ["member"],
      siteGrants: ["db_other"],
    });
    expect(await openEmbed(panel.url, credential)).toMatchObject({ status: 403, code: "FORBIDDEN_SCOPE" });
  });
});

describe("live queries of an embedded page", () => {
  async function connect(panel: Awaited<ReturnType<typeof createPanel>>) {
    const res = await SELF.fetch(`${APP_ORIGIN}/v1/orgs/${panel.auth.orgId}/sites/${panel.id}/realtime?flamingo_embed=1`, {
      headers: { Upgrade: "websocket", Origin: APP_ORIGIN },
    });
    expect(res.status).toBe(101);
    const ws = res.webSocket!;
    const frames: LiveQueryServerFrame[] = [];
    ws.addEventListener("message", (event) => frames.push(JSON.parse(String(event.data)) as LiveQueryServerFrame));
    ws.accept();
    return { ws, frames };
  }
  const subscribe = { op: "subscribe", subId: "notes", collection: "notes", includeInitial: false };

  it("go by the grant, and see the site's records change", async () => {
    const { reader, panel } = await setup();
    await applyTestRulesDo(panel.db, panel.auth, {
      rules: `match /notes/{id} { allow read: if request.auth.token.flamingo.org_member == true; }`,
      indexes: [],
    });
    await panel.db.createRecord(panel.auth, "notes", { body: "initial" }, { id: "n1" });
    const nobody = await connect(panel);
    nobody.ws.send(JSON.stringify(subscribe));
    await vi.waitFor(() => expect(nobody.frames).toContainEqual(expect.objectContaining({ op: "error", code: "UNAUTHENTICATED" })));
    nobody.ws.close();

    const { ws, frames } = await connect(panel);
    ws.send(JSON.stringify({ op: "auth", token: await embedCredential(reader) }));
    ws.send(JSON.stringify(subscribe));
    await vi.waitFor(() => expect(frames).toContainEqual(expect.objectContaining({ op: "subscribed" })));
    expect(frames.find((frame) => frame.op === "auth_ok")).toMatchObject({ principalId: reader.uid });
    await panel.db.updateRecord(panel.auth, "notes/n1", { body: "<h1>New</h1>" });
    await vi.waitFor(() => expect(frames).toContainEqual(expect.objectContaining({ op: "event", subId: "notes" })));
    ws.close();
  });

  it("go on with the next grant on the same socket, and stop at the end of the last one", async () => {
    const { reader, panel } = await setup();
    await applyTestRulesDo(panel.db, panel.auth, {
      rules: `match /notes/{id} { allow read: if request.auth.token.flamingo.org_member == true; }`,
      indexes: [],
    });
    await panel.db.createRecord(panel.auth, "notes", { body: "initial" }, { id: "n1" });
    const { ws, frames } = await connect(panel);
    const events = () => frames.filter((frame) => frame.op === "event").length;
    const publish = (body: string) => panel.db.updateRecord(panel.auth, "notes/n1", { body });
    ws.send(JSON.stringify({ op: "auth", token: await embedCredential(reader) }));
    ws.send(JSON.stringify(subscribe));
    await vi.waitFor(() => expect(frames).toContainEqual(expect.objectContaining({ op: "subscribed" })));

    later(EMBED_GRANT_TTL_MS - 60_000);
    ws.send(JSON.stringify({ op: "auth", token: await embedCredential(reader) }));
    await vi.waitFor(() => expect(frames.filter((frame) => frame.op === "auth_ok")).toHaveLength(2));
    later(2 * 60_000);
    await publish("after the first grant's end");
    await vi.waitFor(() => expect(events()).toBe(1));

    later(EMBED_GRANT_TTL_MS);
    await publish("after the second grant's end");
    await vi.waitFor(() => expect(frames).toContainEqual(expect.objectContaining({ op: "error", code: "TOKEN_EXPIRED" })));
    expect(events()).toBe(1);
    ws.close();
  });
});
