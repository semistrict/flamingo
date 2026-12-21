import { runInDurableObject, SELF } from "cloudflare:test";
import { newHttpBatchRpcSession } from "capnweb";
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
  answerSignIn,
  createPanel,
  databaseOwner,
  embedCredential,
  HOST,
  openEmbed,
  pollSignIn,
  post,
  setMembers,
  signInPerson,
  startSignIn,
  type Person,
} from "./embed-setup.ts";
import { APP_ORIGIN, fakeBouncer } from "./fake-bouncer.ts";

let restore: () => void;
let nth = 0;

beforeEach(() => {
  fakeBouncer.reset();
  restore = fakeBouncer.install();
});

afterEach(() => {
  vi.useRealTimers();
  restore();
});

/** An owner, a member who does not own the panel, and the panel. */
async function setup() {
  const org = `org_embed_${++nth}`;
  const owner = await signInPerson(`sub_owner_${nth}`, org);
  const reader = await signInPerson(`sub_reader_${nth}`, org);
  setMembers(org, [owner.sub, reader.sub]);
  return { org, owner, reader, panel: await createPanel(owner) };
}

function rpc() {
  return newHttpBatchRpcSession<FlamingoRpcRootApi>(`${APP_ORIGIN}/rpc`);
}

/** Pretend Flamingo last heard from Bouncer about this member `ms` ago. */
async function ageMembership({ orgId, uid }: Person, ms: number): Promise<void> {
  await runInDurableObject(env.MEMBER_DO.getByName(doNames.member(orgId, uid)), (_instance, state) => {
    state.storage.sql.exec("UPDATE _embed_membership SET checked_at = checked_at - ?", ms);
  });
}

describe("the embed document", () => {
  it("is the same for everyone, may be framed by any app, and never reads cookies", async () => {
    const { owner, panel } = await setup();
    const [signedOut, signedIn, missing] = await Promise.all([
      SELF.fetch(panel.url),
      SELF.fetch(panel.url, { headers: owner.headers }),
      SELF.fetch(`${APP_ORIGIN}/sites/${owner.orgId}/db_missing/?flamingo_embed=1`),
    ]);
    const html = await signedOut.text();
    expect(await signedIn.text()).toBe(html);
    expect(await missing.text()).toBe(html);
    expect(signedIn.headers.getSetCookie()).toEqual([]);
    expect(html).not.toContain(panel.id);
    expect(html).toContain("/__flamingo/embed.js?v=");
    const ancestors = /frame-ancestors ([^;]+)/.exec(signedOut.headers.get("Content-Security-Policy")!)![1];
    expect(ancestors).toBe("http: https: dockyard7: dockyard7-dev:");
    expect(signedOut.headers.get("X-Frame-Options")).toBeNull();
  });

  it("leaves the normal shell framable by Flamingo only", async () => {
    const { owner, panel } = await setup();
    const res = await SELF.fetch(panel.url.replace("?flamingo_embed=1", ""), { headers: owner.headers });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'self'");
  });
});

describe("signing in from inside an app", () => {
  it("needs a grant, whatever cookies come along", async () => {
    const { owner, panel } = await setup();
    expect(await openEmbed(panel.url, null, owner.headers)).toMatchObject({ status: 401, code: "UNAUTHENTICATED" });
    expect(await openEmbed(panel.url, "flgembed.made.up.x", owner.headers)).toMatchObject({ code: "UNAUTHENTICATED" });
    await expect(
      Promise.resolve(rpc().embeddedSite({ orgId: owner.orgId, databaseId: panel.id, credential: "" }).database().query({ collection: "x" })),
    ).rejects.toThrow("UNAUTHENTICATED");
  });

  it("shows the app's origin and the frame's code, and hands the grant to whoever holds the poll token", async () => {
    const { reader, panel } = await setup();
    const started = await startSignIn(panel.url);
    expect(started.code).toMatch(/^[A-Z]{3}-[A-Z]{3}$/);
    expect(new URL(started.approveUrl).pathname).toBe("/embed/approve");
    expect(started.approveUrl).not.toContain(started.pollToken);
    expect(await pollSignIn(started.pollToken)).toEqual({ status: "pending" });

    const signedOut = await SELF.fetch(started.approveUrl, { redirect: "manual" });
    expect(signedOut.status).toBe(302);
    expect(signedOut.headers.get("Location")).toMatch(/^\/auth\/login\?return_to=%2Fembed%2Fapprove/);

    const page = await SELF.fetch(started.approveUrl, { headers: reader.headers });
    const html = await page.text();
    expect(html).toContain(HOST);
    expect(html).toContain(started.code);
    expect(page.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
    // Looking is not allowing.
    expect(await pollSignIn(started.pollToken)).toEqual({ status: "pending" });

    expect((await answerSignIn(started, reader, "allow")).status).toBe(200);
    const answer = await pollSignIn(started.pollToken);
    expect(answer).toMatchObject({ status: "approved", orgId: reader.orgId });
    // The approval link is worth nothing to a poll.
    const sealed = new URL(started.approveUrl).searchParams.get("request");
    expect((await post("/v1/embed/sign-in/poll", { pollToken: sealed })).status).toBe(400);
  });

  it("refuses an answer posted from another site, and an app without an origin", async () => {
    const { reader, panel } = await setup();
    const started = await startSignIn(panel.url);
    const forged = await answerSignIn(started, reader, "allow", { Origin: HOST, "Sec-Fetch-Site": "cross-site" });
    expect(forged.status).toBe(403);
    expect(await pollSignIn(started.pollToken)).toEqual({ status: "pending" });
    for (const origin of ["null", "file://", "https://a.example/path", "javascript:alert(1)", undefined, 7]) {
      expect((await post("/v1/embed/sign-in", { url: panel.url, origin })).status).toBe(400);
    }
  });

  it("accepts the origins Dockyard 7 runs on", async () => {
    const { reader, panel } = await setup();
    for (const origin of ["http://localhost:5733", "http://127.0.0.1:3773", "http://studio.lan:3773", "dockyard7://app", "dockyard7-dev://app"]) {
      const { opened } = await openEmbed(panel.url, await embedCredential(panel.url, reader, origin));
      expect(opened?.config.viewer.uid).toBe(reader.uid);
    }
  });

  it("says when the viewer refused, ran out of time, or belongs elsewhere", async () => {
    const { reader, panel } = await setup();
    const refused = await startSignIn(panel.url);
    await answerSignIn(refused, reader, "cancel");
    expect(await pollSignIn(refused.pollToken)).toEqual({ status: "denied" });

    const stranger = await signInPerson(`sub_stranger_${nth}`, `org_elsewhere_${nth}`);
    fakeBouncer.onApi("GET", "/api/v1/orgs", () => Response.json({ data: [] }));
    const elsewhere = await startSignIn(panel.url);
    const page = await SELF.fetch(elsewhere.approveUrl, { headers: stranger.headers });
    expect(page.status).toBe(403);
    expect(await pollSignIn(elsewhere.pollToken)).toEqual({ status: "no-access" });

    const late = await startSignIn(panel.url);
    vi.useFakeTimers({ now: Date.now() + 11 * 60 * 1000, toFake: ["Date"] });
    expect(await pollSignIn(late.pollToken)).toEqual({ status: "expired" });
    expect((await SELF.fetch(late.approveUrl, { headers: reader.headers })).status).toBe(410);
  });
});

describe("an embed grant", () => {
  it("opens the page as its viewer, with their own rights, in a frame the app may contain", async () => {
    const { owner, reader, panel } = await setup();
    const credential = await embedCredential(panel.url, reader);
    const { opened } = await openEmbed(panel.url, credential);
    expect(opened).toMatchObject({
      title: "Panel",
      route: "",
      config: { databaseId: panel.id, viewer: { uid: reader.uid }, viewerIsOwner: false, chrome: false },
    });
    const page = await SELF.fetch(`${APP_ORIGIN}${opened!.sandboxUrl}`);
    expect(page.headers.get("Content-Security-Policy")).toContain("frame-ancestors http: https:");
    expect(await page.text()).toContain("<h1>Hi</h1>");

    const site = { orgId: owner.orgId, databaseId: panel.id, credential };
    // Default rules: members read, only owners write.
    await expect(Promise.resolve(rpc().embeddedSite(site).database().create("notes", { a: 1 }))).rejects.toThrow("RULE_DENIED");
    const asOwner = { ...site, credential: await embedCredential(panel.url, owner) };
    const note = await rpc().embeddedSite(asOwner).database().create("notes", { a: 1 });
    expect((await rpc().embeddedSite(site).database().get(note.path))?.data).toEqual({ a: 1 });
  });

  it("does nothing outside embeds: not the Console, the API, MCP, or the normal page", async () => {
    const { owner, panel } = await setup();
    const credential = await embedCredential(panel.url, owner);
    const bearer = { Authorization: `Bearer ${credential}` };
    const statuses = await Promise.all([
      SELF.fetch(`${APP_ORIGIN}/api/console/embedding-apps`, { headers: { ...bearer, [EMBED_CREDENTIAL_HEADER]: credential } }),
      post(`/v1/orgs/${owner.orgId}/dbs/${panel.id}/assets/upload?filename=a.txt`, "text", bearer),
      post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" }, bearer),
    ]).then((all) => all.map((res) => res.status));
    expect(statuses).toEqual([401, 401, 401]);
    await expect(Promise.resolve(rpc().authenticate({ orgId: owner.orgId, token: credential }).overview())).rejects.toThrow();
  });

  it("is only good for the app, the organization and the time it was given for", async () => {
    const { reader, panel } = await setup();
    const credential = await embedCredential(panel.url, reader);
    const [prefix] = credential.split(encodeURIComponent(HOST));
    const replayed = `${prefix}${encodeURIComponent("https://evil.example")}`;
    expect(await openEmbed(panel.url, replayed)).toMatchObject({ code: "UNAUTHENTICATED" });

    const other = await setup();
    expect(await openEmbed(other.panel.url, credential)).toMatchObject({ code: "ORG_MISMATCH" });

    vi.useFakeTimers({ now: Date.now() + EMBED_GRANT_TTL_MS + 1_000, toFake: ["Date"] });
    expect(await openEmbed(panel.url, credential)).toMatchObject({ code: "TOKEN_EXPIRED" });
  });

  it("ends for every panel of an app once its viewer removes the app", async () => {
    const { owner, reader, panel } = await setup();
    const [first, second, elsewhere] = [
      await embedCredential(panel.url, reader),
      await embedCredential(panel.url, reader),
      await embedCredential(panel.url, reader, "http://localhost:5733"),
    ];
    const apps = `${APP_ORIGIN}/api/console/embedding-apps`;
    const listed = await (await SELF.fetch(apps, { headers: reader.headers })).json<{ apps: { origin: string }[] }>();
    expect(listed.apps.map((app) => app.origin)).toEqual(["http://localhost:5733", HOST]);
    const removal = `${apps}?origin=${encodeURIComponent(HOST)}`;
    // Not someone else's to remove, nor another site's.
    await SELF.fetch(removal, { method: "DELETE", headers: owner.headers });
    expect((await SELF.fetch(removal, { method: "DELETE", headers: { ...reader.headers, Origin: HOST } })).status).toBe(403);
    expect((await openEmbed(panel.url, first)).status).toBe(200);

    expect(await (await SELF.fetch(removal, { method: "DELETE", headers: reader.headers })).json()).toMatchObject({ revoked: true });
    expect(await openEmbed(panel.url, first)).toMatchObject({ code: "UNAUTHENTICATED" });
    expect(await openEmbed(panel.url, second)).toMatchObject({ code: "UNAUTHENTICATED" });
    expect((await openEmbed(panel.url, elsewhere)).status).toBe(200);
  });

  it("ends when the viewer leaves the organization, and holds for a while when Bouncer can't say", async () => {
    const { org, owner, reader, panel } = await setup();
    const credential = await embedCredential(panel.url, reader);
    const site = { orgId: owner.orgId, databaseId: panel.id, credential };
    setMembers(org, [owner.sub]);
    // Just confirmed by their own sign-in.
    expect((await openEmbed(panel.url, credential)).status).toBe(200);

    fakeBouncer.onApi("GET", `/api/v1/orgs/${org}/members`, () => new Response("down", { status: 503 }));
    await ageMembership(reader, 10 * 60 * 1000);
    expect((await openEmbed(panel.url, credential)).status).toBe(200);
    await ageMembership(reader, 60 * 60 * 1000);
    expect(await openEmbed(panel.url, credential)).toMatchObject({ code: "UPSTREAM_UNAVAILABLE" });

    // Bouncer answers again, and Flamingo asks it again once it has left it alone for a moment.
    vi.useFakeTimers({ now: Date.now() + 20_000, toFake: ["Date"] });
    setMembers(org, [owner.sub]);
    expect(await openEmbed(panel.url, credential)).toMatchObject({ status: 403, code: "FORBIDDEN_SCOPE" });
    await expect(Promise.resolve(rpc().embeddedSite(site).database().query({ collection: "notes" }))).rejects.toThrow("FORBIDDEN_SCOPE");
    await expect(Promise.resolve(rpc().embeddedSite(site).clone({ name: "Mine", key: "k" }))).rejects.toThrow("FORBIDDEN_SCOPE");

    // Added back: the same grant works again.
    setMembers(org, [owner.sub, reader.sub]);
    await ageMembership(reader, 2 * 60 * 1000);
    expect((await openEmbed(panel.url, credential)).status).toBe(200);
  });

  it("tells a missing page from one that is not the viewer's", async () => {
    const { reader, panel } = await setup();
    const credential = await embedCredential(panel.url, reader);
    expect(await openEmbed(panel.url.replace("/?", "/nowhere?"), credential)).toMatchObject({ status: 404, code: "NOT_FOUND" });
    expect(await openEmbed(`${APP_ORIGIN}/elsewhere`, credential)).toMatchObject({ code: "NOT_FOUND" });
    expect(await openEmbed("https://evil.example/", credential)).toMatchObject({ code: "NOT_FOUND" });
    await panel.db.rulesApply(panel.auth, { rules: "match /{path=**} { allow read: if false; }", indexes: [] });
    expect(await openEmbed(panel.url, credential)).toMatchObject({ code: "RULE_DENIED" });
  });
});

describe("live queries of an embedded page", () => {
  async function connect(panel: Awaited<ReturnType<typeof createPanel>>, headers: Record<string, string> = {}) {
    const res = await SELF.fetch(`${APP_ORIGIN}/v1/orgs/${panel.auth.orgId}/dbs/${panel.id}/realtime?flamingo_embed=1`, {
      headers: { Upgrade: "websocket", Origin: APP_ORIGIN, ...headers },
    });
    expect(res.status).toBe(101);
    const ws = res.webSocket!;
    const frames: LiveQueryServerFrame[] = [];
    ws.addEventListener("message", (event) => frames.push(JSON.parse(String(event.data)) as LiveQueryServerFrame));
    ws.accept();
    return { ws, frames };
  }
  const subscribe = { op: "subscribe", subId: "pages", collection: "flamingo:pages", includeInitial: false };

  it("go by the grant, never by the cookie, and see the site's own files change", async () => {
    const { owner, reader, panel } = await setup();
    const cookieOnly = await connect(panel, owner.headers);
    cookieOnly.ws.send(JSON.stringify(subscribe));
    await vi.waitFor(() => expect(cookieOnly.frames).toContainEqual(expect.objectContaining({ op: "error", code: "UNAUTHENTICATED" })));

    const { ws, frames } = await connect(panel);
    const credential = await embedCredential(panel.url, reader);
    ws.send(JSON.stringify({ op: "auth", token: credential }));
    ws.send(JSON.stringify(subscribe));
    await vi.waitFor(() => expect(frames).toContainEqual(expect.objectContaining({ op: "subscribed" })));
    const ok = frames.find((frame) => frame.op === "auth_ok");
    expect(ok).toMatchObject({ principalId: reader.uid });
    await panel.db.updateRecord(panel.auth, "flamingo:pages/home", { body: "<h1>New</h1>" });
    await vi.waitFor(() => expect(frames).toContainEqual(expect.objectContaining({ op: "event", subId: "pages" })));

    // The same socket takes the grant again when asked to, and nothing once it is revoked.
    ws.send(JSON.stringify({ op: "auth", token: credential }));
    await vi.waitFor(() => expect(frames.filter((frame) => frame.op === "auth_ok")).toHaveLength(2));
    await env.MEMBER_DO.getByName(doNames.member(reader.orgId, reader.uid)).revokeEmbeddingApp(HOST);
    const seen = frames.length;
    await panel.db.updateRecord(panel.auth, "flamingo:pages/home", { body: "<h1>Newer</h1>" });
    await vi.waitFor(() => expect(frames.slice(seen)).toContainEqual(expect.objectContaining({ op: "error" })));
    expect(frames.slice(seen).filter((frame) => frame.op === "event")).toEqual([]);
    ws.close();
    cookieOnly.ws.close();
  });

  it("refuse a grant that was revoked", async () => {
    const { reader, panel } = await setup();
    const credential = await embedCredential(panel.url, reader);
    await env.MEMBER_DO.getByName(doNames.member(reader.orgId, reader.uid)).revokeEmbeddingApp(HOST);
    const { ws, frames } = await connect(panel);
    ws.send(JSON.stringify({ op: "auth", token: credential }));
    await vi.waitFor(() =>
      expect(frames).toContainEqual(
        expect.objectContaining({ op: "error", code: "UNAUTHENTICATED", message: expect.stringContaining("revoked") }),
      ),
    );
  });
});

describe("copying a panel's database", () => {
  const RULES = `match /notes/{id} {
  allow read: if request.auth.token.flamingo.org_member == true;
}
match /flamingo:pages/{id} {
  allow read: if request.auth.token.flamingo.org_member == true;
}
match /private/{id} {
  allow read: if false;
}
match /unlisted/{id} {
  allow get: if true;
  allow list: if false;
}`;

  /** What a member, not an owner, may see of a database is all their copy has. */
  async function setupCopy() {
    const base = await setup();
    const { db, auth } = base.panel;
    const file = async (name: string, text: string) => {
      const res = await SELF.fetch(
        `${APP_ORIGIN}/v1/orgs/${auth.orgId}/dbs/${base.panel.id}/assets/upload?filename=${name}`,
        { method: "POST", headers: { ...base.owner.headers, "Content-Type": "text/plain", "X-Flamingo-Site": "1" }, body: text },
      );
      expect(res.status).toBeLessThan(300);
      return { $asset: ((await res.json()) as { assetId: string }).assetId };
    };
    await db.createRecord(auth, "notes", { text: "shared", file: await file("a.txt", "readable") }, { id: "n1" });
    const session = await db.createSession(auth, { agentId: "agt_embed", participants: [], metadata: {} });
    await db.createRecord({ ...auth, session }, "notes", { signed: { $identity: true } }, { id: "n2" });
    await db.createRecord(auth, "private", { text: "secret", file: await file("b.txt", "hidden") }, { id: "p1" });
    await db.createRecord(auth, "unlisted", { text: "only by id" }, { id: "u1" });
    await db.createRecord(
      auth,
      "flamingo:apis",
      { hosts: ["api.example.com"], auth: { type: "headers", headers: { Authorization: { $secret: "Bearer hush_4242" } }, query: {} } },
      { id: "example" },
    );
    await db.rulesApply(auth, { rules: RULES, indexes: [] });
    return base;
  }

  async function contents({ orgId, uid }: Person, databaseId: string) {
    return runInDurableObject(env.DATABASE_DO.getByName(doNames.database(orgId, databaseId)), async (instance, state) => ({
      rules: (await instance.rulesGet(databaseOwner(orgId, uid))).rules,
      paths: state.storage.sql
        .exec<{ path: string }>("SELECT path FROM _records ORDER BY path")
        .toArray()
        .map((row) => row.path),
      dump: JSON.stringify(state.storage.sql.exec("SELECT * FROM _records").toArray()),
    }));
  }

  it("gives a member what they can read, and says something was left out", async () => {
    const { reader, panel } = await setupCopy();
    const site = { orgId: reader.orgId, databaseId: panel.id, credential: await embedCredential(panel.url, reader) };
    const copy = await rpc().embeddedSite(site).clone({ name: "Fork", key: "fork:1" });
    expect(copy.partial).toBe(true);
    const { paths, dump, rules } = await contents(reader, copy.databaseId);
    expect(paths).toEqual(expect.arrayContaining(["flamingo:pages/home", "notes/n1", "notes/n2"]));
    expect(paths.filter((path) => /private|unlisted/.test(path))).toEqual([]);
    expect(dump).not.toMatch(/secret|hush_4242|only by id/);
    expect(rules).toContain("match /private/{id}");

    // Theirs alone, with its own files; the source is as it was.
    const theirs = { ...site, databaseId: copy.databaseId };
    await rpc().embeddedSite(theirs).database().update("notes/n1", { text: "mine" });
    expect(await panel.db.getRecord(panel.auth, "notes/n1")).toMatchObject({ data: { text: "shared" } });
    const files = await runInDurableObject(
      env.DATABASE_DO.getByName(doNames.database(reader.orgId, copy.databaseId)),
      (_instance, state) => state.storage.sql.exec("SELECT * FROM _assets").toArray().length,
    );
    expect(files).toBe(1);
  });

  it("gives an owner everything but secrets and identities", async () => {
    const { owner, panel } = await setupCopy();
    const site = { orgId: owner.orgId, databaseId: panel.id, credential: await embedCredential(panel.url, owner) };
    const copy = await rpc().embeddedSite(site).clone({ name: "Fork", key: "fork:1" });
    expect(copy.partial).toBe(false);
    const { paths, dump } = await contents(owner, copy.databaseId);
    expect(paths).toEqual(expect.arrayContaining(["private/p1", "unlisted/u1", "notes/n1"]));
    expect(dump).not.toContain("hush_4242");
  });

  it("makes one copy per viewer and key, however often it is asked for", async () => {
    const { owner, reader, panel } = await setupCopy();
    const site = { orgId: reader.orgId, databaseId: panel.id, credential: await embedCredential(panel.url, reader) };
    const first = await rpc().embeddedSite(site).clone({ name: "Fork", key: "k" });
    expect(await rpc().embeddedSite(site).clone({ name: "Other name", key: "k" })).toEqual(first);
    const another = await rpc().embeddedSite(site).clone({ name: "Fork", key: "k2" });
    expect(another.databaseId).not.toBe(first.databaseId);
    const owners = await rpc()
      .embeddedSite({ ...site, credential: await embedCredential(panel.url, owner) })
      .clone({ name: "Fork", key: "k" });
    expect(owners.databaseId).not.toBe(first.databaseId);
    for (const key of ["", "x".repeat(257), 7 as unknown as string]) {
      await expect(Promise.resolve(rpc().embeddedSite(site).clone({ name: "Fork", key }))).rejects.toThrow("INVALID_QUERY");
    }
  });

  it("leaves nothing behind when it fails halfway, and a retry starts over", async () => {
    const { reader, panel } = await setupCopy();
    const site = { orgId: reader.orgId, databaseId: panel.id, credential: await embedCredential(panel.url, reader) };
    const databases = () =>
      runInDurableObject(env.ORG_DO.getByName(doNames.org(reader.orgId)), (_instance, state) =>
        state.storage.sql.exec<{ id: string }>("SELECT id FROM _databases ORDER BY id").toArray().map(({ id }) => id),
      );
    const before = await databases();
    // The source loses a file's object: the copy fails after its first documents.
    const break_ = (sql: string) => runInDurableObject(panel.db, (_instance, state) => void state.storage.sql.exec(sql));
    await break_("UPDATE _assets SET object_key = object_key || '.gone'");
    await expect(Promise.resolve(rpc().embeddedSite(site).clone({ name: "Fork", key: "k" }))).rejects.toThrow();
    expect(await databases()).toEqual(before);
    await break_("UPDATE _assets SET object_key = replace(object_key, '.gone', '')");
    const copy = await rpc().embeddedSite(site).clone({ name: "Fork", key: "k" });
    expect(await databases()).toEqual(expect.arrayContaining([copy.databaseId]));
  });

  it("refuses whoever may read none of it, or is not a member", async () => {
    const { reader, panel } = await setupCopy();
    const credential = await embedCredential(panel.url, reader);
    const site = { orgId: reader.orgId, databaseId: panel.id, credential };
    await panel.db.rulesApply(panel.auth, { rules: "match /{path=**} { allow read: if false; }", indexes: [] });
    await expect(Promise.resolve(rpc().embeddedSite(site).clone({ name: "Fork", key: "k" }))).rejects.toThrow("RULE_DENIED");

    const outsider = await setup();
    await expect(
      Promise.resolve(
        rpc()
          .embeddedSite({ ...site, credential: await embedCredential(outsider.panel.url, outsider.reader) })
          .clone({ name: "Fork", key: "k" }),
      ),
    ).rejects.toThrow("ORG_MISMATCH");
  });
});
