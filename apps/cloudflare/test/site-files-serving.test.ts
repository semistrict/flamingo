import { runInDurableObject, SELF } from "cloudflare:test";
import { doNames } from "@flamingo/protocol";
import { describe, expect, it } from "vitest";
import type { Env } from "../src/env.ts";
import { siteVersionKey, type SiteAddress, type SiteVersion } from "../src/site-files/manifest.ts";
import { handleSitePageRequest } from "../src/sites/pages.ts";
import type { SandboxPageGrant } from "../src/sites/sandbox-token.ts";
import { ORIGIN } from "./encryption-helpers.ts";
import { env } from "./env.ts";
import { useFakeSsec } from "./fake-r2-ssec.ts";
import { liveSandboxToken } from "./sandbox-helper.ts";
import { large, openSite, type TestSite } from "./site-builds-helper.ts";

useFakeSsec();

const addressOf = ({ org, databaseId }: TestSite): SiteAddress => ({ orgId: org.orgId, databaseId });
const tokenOf = (site: TestSite, options?: Partial<SandboxPageGrant>) => liveSandboxToken(addressOf(site), options);
const get = (token: string, route: string, headers?: HeadersInit) => SELF.fetch(`${ORIGIN}/sandbox/${token}/${route}`, { headers });

/** The Worker's environment, with every Durable Object out of reach. */
function withoutDurableObjects(overrides: Partial<Env> = {}): Env {
  const unreachable = {
    getByName: (name: string) => {
      throw new Error(`Asked the Durable Object '${name}'.`);
    },
  };
  return { ...env, ORG_DO: unreachable, USER_DO: unreachable, MEMBER_DO: unreachable, DATABASE_DO: unreachable, ...overrides } as unknown as Env;
}

async function serve(from: Env, token: string, route: string, headers?: HeadersInit): Promise<Response> {
  const url = new URL(`${ORIGIN}/sandbox/${token}/${route}`);
  return (await handleSitePageRequest(new Request(url, { headers }), from, url))!;
}

describe("a page's files", () => {
  it("are served without any Durable Object", async () => {
    const site = await openSite("no-objects");
    await site.deploy({ "index.html": "<title>Hi</title><p>home</p>", "app.js": "small()", "big.js": large("big") });
    const token = await tokenOf(site);
    const from = withoutDurableObjects();

    const page = await serve(from, token, "");
    expect([page.status, page.headers.get("Cache-Control")]).toEqual([200, "private, no-cache"]);
    expect(await page.text()).toContain("<p>home</p>");
    expect((await serve(from, token, "", { "If-None-Match": page.headers.get("ETag")! })).status).toBe(304);

    for (const [route, body] of [["app.js", "small()"], ["big.js", large("big")]] as const) {
      const file = await serve(from, token, route);
      expect([file.status, file.headers.get("Cache-Control"), await file.text()]).toEqual([
        200,
        "private, max-age=31536000, immutable",
        body,
      ]);
      expect((await serve(from, token, route, { "If-None-Match": file.headers.get("ETag")! })).status).toBe(304);
    }
    expect((await serve(from, token, "missing.js")).status).toBe(404);
  });

  it("have the same URL every time, until the site or how it is shown changes", async () => {
    const site = await openSite("same-url");
    await site.deploy({ "index.html": "one" });
    const first = await tokenOf(site);
    expect(await tokenOf(site)).toBe(first);
    expect(await tokenOf(site, { themeVersion: 2 })).not.toBe(first);
    expect(await tokenOf(site, { hideChrome: true })).not.toBe(first);
    await site.deploy({ "index.html": "two" });
    expect(await tokenOf(site)).not.toBe(first);
  });

  it("stay those of the version the page was opened with", async () => {
    const site = await openSite("old-version");
    await site.deploy({ "index.html": "<p>one</p>", "app.js": "one()" });
    const opened = await tokenOf(site);
    await site.deploy({ "index.html": "<p>two</p>", "app.js": "two()" });
    expect(await (await get(opened, "app.js")).text()).toBe("one()");
    expect(await (await get(opened, "")).text()).toContain("<p>one</p>");
    expect(await site.page("app.js")).toEqual([200, "two()"]);
  });

  it("are only those of the site the token names", async () => {
    const [mine, other] = await Promise.all([openSite("mine"), openSite("other")]);
    await other.deploy({ "index.html": "theirs" });
    const token = await tokenOf(other, addressOf(mine));
    const res = await get(token, "");
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("flamingo:sandbox-expired");
  });
});

describe("the manifest of a version", () => {
  const manifestKeys = async (site: TestSite) => {
    const { orgId, databaseId } = addressOf(site);
    const { keys } = await env.SITE_MANIFESTS!.list({ prefix: siteVersionKey({ orgId, databaseId }, { kind: "build", id: "" }) });
    return keys.map(({ name }) => name);
  };

  it("is in KV as soon as the site is deployed, and tells nobody who reads KV its keys", async () => {
    const site = await openSite("kv");
    const { id } = await site.deploy({ "index.html": "home", "secret-name.js": "1" });
    const version: SiteVersion = { kind: "build", id };
    expect(await manifestKeys(site)).toEqual([siteVersionKey(addressOf(site), version)]);
    const stored = (await env.SITE_MANIFESTS!.get(siteVersionKey(addressOf(site), version)))!;
    expect(stored).not.toContain("secret-name");
    expect(atob(stored.split(".").at(-1)!.replaceAll("-", "+").replaceAll("_", "/"))).not.toContain("secret-name");
  });

  it("is made again when KV has none, and pages are served without KV", async () => {
    const site = await openSite("no-kv");
    await site.deploy({ "index.html": "home", "app.js": "1" });
    for (const key of await manifestKeys(site)) await env.SITE_MANIFESTS!.delete(key);
    expect((await serve({ ...env, SITE_MANIFESTS: undefined }, await tokenOf(site), "app.js")).status).toBe(200);

    const unreadable = { get: () => Promise.reject(new Error("KV is down.")) } as unknown as KVNamespace;
    const other = await openSite("kv-down");
    await other.deploy({ "app.js": "2" });
    expect(await (await serve({ ...env, SITE_MANIFESTS: unreadable }, await tokenOf(other), "app.js")).text()).toBe("2");
  });
});

describe("where a site's files are stored", () => {
  const contents = (site: TestSite) =>
    site.sql<{ inline: number; object_key: string | null }>(
      "SELECT inline_body IS NOT NULL AS inline, object_key FROM _site_build_contents",
    );

  it("puts every file of a build in object storage, however small", async () => {
    const site = await openSite("small-files");
    await site.deploy({ "index.html": "tiny", "empty.txt": "", "big.js": large("big") });
    expect(await contents(site)).toEqual(Array.from({ length: 3 }, () => ({ inline: 0, object_key: expect.any(String) })));
  });

  it("puts the small files of an older build there when it is next served", async () => {
    const site = await openSite("inline-build");
    const { id } = await site.deploy({ "app.js": "from before" });
    // As builds were stored until now.
    await runInDurableObject(site.dbStub, (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE _site_build_contents SET inline_body = ?, object_key = NULL, object_key_id = NULL",
        new TextEncoder().encode("from before"),
      );
    });
    await env.SITE_MANIFESTS!.delete(siteVersionKey(addressOf(site), { kind: "build", id }));
    // It still remembers the manifest it made at the deploy.
    await runInDurableObject(site.dbStub, (_instance, state) => state.abort()).catch(() => {});
    const dbStub = env.DATABASE_DO.getByName(doNames.site(site.org.orgId, site.databaseId));

    const token = await tokenOf(site);
    expect(await (await get(token, "app.js")).text()).toBe("from before");
    const rows = await runInDurableObject(dbStub, (_instance, state) =>
      state.storage.sql.exec<{ object_key: string | null }>("SELECT object_key FROM _site_build_contents").toArray(),
    );
    expect(rows).toEqual([{ object_key: expect.any(String) }]);
  });

  it("does the same for a commit's small files, which Git keeps too", async () => {
    const site = await openSite("commit");
    await site.push({ "index.html": "<p>from git</p>", "app.js": "git()" });
    expect(await site.page("app.js")).toEqual([200, "git()"]);
    const from = withoutDurableObjects();
    expect(await (await serve(from, await tokenOf(site), "app.js")).text()).toBe("git()");
  });
});
