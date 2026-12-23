import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  buildPackfile,
  concatBytes,
  decodePktLines,
  DELIM_PKT,
  encodePktLine,
  FLUSH_PKT,
  hashGitObject,
  parsePackfile,
  ZERO_OID,
  type GitObject,
} from "@flamingo/core/git";
import { doNames } from "@flamingo/protocol";
import { env } from "./env.ts";
import { ORIGIN, setupOrg } from "./encryption-helpers.ts";
import { useFakeSsec } from "./fake-r2-ssec.ts";
import { deployTestSiteHttp } from "./git-site-helper.ts";

useFakeSsec();

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function makeTree(entries: Array<{ mode: string; name: string; oid: string }>): GitObject {
  const enc = new TextEncoder();
  const chunks: Uint8Array[] = [];
  for (const e of entries) {
    chunks.push(enc.encode(`${e.mode} ${e.name}\0`), hexToBytes(e.oid));
  }
  const content = concatBytes(chunks);
  return { oid: hashGitObject("tree", content), type: "tree", content };
}

function makeCommit(treeOid: string, parents: string[], message: string): GitObject {
  const lines = [`tree ${treeOid}`, ...parents.map((p) => `parent ${p}`)];
  lines.push("author Worker Test <worker@example.test> 1700000000 +0000");
  lines.push("committer Worker Test <worker@example.test> 1700000000 +0000");
  lines.push("", message);
  const content = new TextEncoder().encode(lines.join("\n"));
  return { oid: hashGitObject("commit", content), type: "commit", content };
}

describe("Git Smart HTTP inside workerd (Cloudflare Workers + SQLite DO + R2 SSE-C)", () => {
  it("handles Protocol v2 info/refs, receive-pack (inline + R2 large blob), upload-pack fetch, and deploy ancestry", async () => {
    const org = await setupOrg("git-worker");
    const { databaseId } = await org.createDatabase("git-db");
    const base = `${ORIGIN}/v1/orgs/${org.orgId}/sites/${databaseId}/git`;
    const authHeader = { Authorization: `Bearer ${org.accessToken}` };

    // 1. Unauthenticated returns 401 Basic challenge.
    const unauth = await SELF.fetch(`${base}/info/refs?service=git-upload-pack`, {
      headers: { "Git-Protocol": "version=2" },
    });
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("www-authenticate")).toContain("Basic");

    // 2. Authenticated Protocol v2 info/refs begins directly with `version 2\n`.
    const refsRes = await SELF.fetch(`${base}/info/refs?service=git-upload-pack`, {
      headers: { ...authHeader, "Git-Protocol": "version=2" },
    });
    expect(refsRes.status).toBe(200);
    expect(refsRes.headers.get("content-type")).toBe("application/x-git-upload-pack-advertisement");
    const { lines: refLines } = decodePktLines(new Uint8Array(await refsRes.arrayBuffer()));
    expect(refLines[0]).toMatchObject({ kind: "data", text: "version 2\n" });

    // 3. Push a commit containing both an inline blob and a 70 KiB R2-backed blob via receive-pack.
    const smallBlobContent = new TextEncoder().encode("hello workerd git\n");
    const largeBlobContent = new Uint8Array(70 * 1024);
    for (let i = 0; i < largeBlobContent.length; i++) largeBlobContent[i] = (i * 13) & 0xff;

    const smallBlob: GitObject = {
      type: "blob",
      oid: hashGitObject("blob", smallBlobContent),
      content: smallBlobContent,
    };
    const largeBlob: GitObject = {
      type: "blob",
      oid: hashGitObject("blob", largeBlobContent),
      content: largeBlobContent,
    };
    const tree = makeTree([
      { mode: "100644", name: "big.bin", oid: largeBlob.oid },
      { mode: "100644", name: "hello.txt", oid: smallBlob.oid },
    ]);
    const commit = makeCommit(tree.oid, [], "initial workerd commit\n");

    const pack = buildPackfile([commit, tree, smallBlob, largeBlob]);
    const pushBody = concatBytes([
      encodePktLine(`${ZERO_OID} ${commit.oid} refs/heads/main\0report-status side-band-64k atomic\n`),
      FLUSH_PKT,
      pack,
    ]);

    const pushRes = await SELF.fetch(`${base}/git-receive-pack`, {
      method: "POST",
      headers: { ...authHeader, "Content-Type": "application/x-git-receive-pack-request" },
      body: new Uint8Array(pushBody),
    });
    expect(pushRes.status).toBe(200);
    const pushBytes = new Uint8Array(await pushRes.arrayBuffer());
    const pushText = new TextDecoder().decode(pushBytes);
    expect(pushText).toContain("unpack ok");
    expect(pushText).toContain("ok refs/heads/main");

    // 4. Protocol v2 `ls-refs` sees `refs/heads/main` -> commit.oid.
    const lsRefsReq = concatBytes([
      encodePktLine("command=ls-refs\n"),
      DELIM_PKT,
      encodePktLine("symrefs\n"),
      encodePktLine("ref-prefix HEAD\n"),
      encodePktLine("ref-prefix refs/heads/\n"),
      FLUSH_PKT,
    ]);
    const lsRefsRes = await SELF.fetch(`${base}/git-upload-pack`, {
      method: "POST",
      headers: {
        ...authHeader,
        "Git-Protocol": "version=2",
        "Content-Type": "application/x-git-upload-pack-request",
      },
      body: new Uint8Array(lsRefsReq),
    });
    expect(lsRefsRes.status).toBe(200);
    const lsRefsText = new TextDecoder().decode(new Uint8Array(await lsRefsRes.arrayBuffer()));
    expect(lsRefsText).toContain(`${commit.oid} HEAD symref-target:refs/heads/main`);
    expect(lsRefsText).toContain(`${commit.oid} refs/heads/main`);

    // 5. Protocol v2 `fetch` returns a valid packfile containing the R2-backed blob too!
    const fetchReq = concatBytes([
      encodePktLine("command=fetch\n"),
      DELIM_PKT,
      encodePktLine(`want ${commit.oid}\n`),
      encodePktLine("done\n"),
      FLUSH_PKT,
    ]);
    const fetchRes = await SELF.fetch(`${base}/git-upload-pack`, {
      method: "POST",
      headers: {
        ...authHeader,
        "Git-Protocol": "version=2",
        "Content-Type": "application/x-git-upload-pack-request",
      },
      body: new Uint8Array(fetchReq),
    });
    expect(fetchRes.status).toBe(200);
    const fetchBytes = new Uint8Array(await fetchRes.arrayBuffer());
    const { lines: fetchLines } = decodePktLines(fetchBytes);
    const packChunks: Uint8Array[] = [];
    for (const line of fetchLines) {
      if (line.kind === "data" && line.bytes.byteLength > 1 && line.bytes[0] === 1) {
        packChunks.push(line.bytes.subarray(1));
      }
    }
    const unpacked = await parsePackfile(concatBytes(packChunks));
    expect(unpacked.map((o) => o.oid).sort()).toEqual([commit.oid, tree.oid, smallBlob.oid, largeBlob.oid].sort());
    const unpackedLarge = unpacked.find((o) => o.oid === largeBlob.oid)!;
    expect(unpackedLarge.content).toEqual(largeBlobContent);

    // 6. Inspect Git status via MCP inside workerd — deploy metadata is recorded automatically on push.
    const inspected = await org.mcp<{
      gitUrl: string;
      refs: Array<{ name: string; oid: string }>;
      objectCount: number;
      deploy: { commit: string; ref: string; deployedAt: string; deployedBy: string | null } | null;
    }>(
      "site_inspect",
      { siteId: databaseId, section: "git" },
    );
    expect(inspected.isError).toBe(false);
    expect(inspected.body.gitUrl).toBe(base);
    expect(inspected.body.refs).toEqual([{ name: "refs/heads/main", oid: commit.oid }]);
    expect(inspected.body.objectCount).toBe(4);
    expect(inspected.body.deploy?.commit).toBe(commit.oid);
    expect(inspected.body.deploy?.ref).toBe("refs/heads/main");

    // Non-commit object (blob OID) pushed to refs/heads/main is rejected before mutating refs.
    const badPushRes = await SELF.fetch(`${base}/git-receive-pack`, {
      method: "POST",
      headers: { ...authHeader, "Content-Type": "application/x-git-receive-pack-request" },
      body: new Uint8Array(
        concatBytes([
          encodePktLine(`${commit.oid} ${smallBlob.oid} refs/heads/main\0report-status\n`),
          FLUSH_PKT,
        ]),
      ),
    });
    expect(badPushRes.status).toBe(200);
    expect(new TextDecoder().decode(new Uint8Array(await badPushRes.arrayBuffer()))).toContain("ng refs/heads/main");
  });

  it("GCs orphaned R2/SQLite objects on branch delete and force-push", async () => {
    const org = await setupOrg("git-hardening");
    const { databaseId } = await org.createDatabase("git-gc-db");
    const base = `${ORIGIN}/v1/orgs/${org.orgId}/sites/${databaseId}/git`;
    const authHeader = { Authorization: `Bearer ${org.accessToken}` };

    // 1. Push main with a small commit (3 objects: commit, tree, blob).
    const mainBlobContent = new TextEncoder().encode("main content\n");
    const mainBlob: GitObject = {
      type: "blob",
      oid: hashGitObject("blob", mainBlobContent),
      content: mainBlobContent,
    };
    const mainTree = makeTree([{ mode: "100644", name: "main.txt", oid: mainBlob.oid }]);
    const mainCommit = makeCommit(mainTree.oid, [], "main commit\n");

    const pushMain = await SELF.fetch(`${base}/git-receive-pack`, {
      method: "POST",
      headers: { ...authHeader, "Content-Type": "application/x-git-receive-pack-request" },
      body: new Uint8Array(
        concatBytes([
          encodePktLine(`${ZERO_OID} ${mainCommit.oid} refs/heads/main\0report-status atomic\n`),
          FLUSH_PKT,
          buildPackfile([mainCommit, mainTree, mainBlob]),
        ]),
      ),
    });
    expect(pushMain.status).toBe(200);
    expect(new TextDecoder().decode(new Uint8Array(await pushMain.arrayBuffer()))).toContain("ok refs/heads/main");

    // 3. Push a feature branch containing a 70 KiB R2-backed blob (+3 objects => 6 total).
    const featureBigContent = new Uint8Array(70 * 1024);
    for (let i = 0; i < featureBigContent.length; i++) featureBigContent[i] = (i * 29 + 5) & 0xff;
    const featureBigBlob: GitObject = {
      type: "blob",
      oid: hashGitObject("blob", featureBigContent),
      content: featureBigContent,
    };
    const featureTree = makeTree([{ mode: "100644", name: "huge.bin", oid: featureBigBlob.oid }]);
    const featureCommit = makeCommit(featureTree.oid, [mainCommit.oid], "feature big blob\n");

    const pushFeature = await SELF.fetch(`${base}/git-receive-pack`, {
      method: "POST",
      headers: { ...authHeader, "Content-Type": "application/x-git-receive-pack-request" },
      body: new Uint8Array(
        concatBytes([
          encodePktLine(`${ZERO_OID} ${featureCommit.oid} refs/heads/feature\0report-status atomic\n`),
          FLUSH_PKT,
          buildPackfile([featureCommit, featureTree, featureBigBlob]),
        ]),
      ),
    });
    expect(pushFeature.status).toBe(200);
    expect(new TextDecoder().decode(new Uint8Array(await pushFeature.arrayBuffer()))).toContain("ok refs/heads/feature");

    const statusBeforeDelete = await org.mcp<{ objectCount: number }>("site_inspect", {
      siteId: databaseId,
      section: "git",
    });
    expect(statusBeforeDelete.isError).toBe(false);
    expect(statusBeforeDelete.body.objectCount).toBe(6);

    // 4. Delete refs/heads/feature -> opportunistic GC must remove the 3 orphaned objects (including the 70 KiB R2 blob).
    const deleteFeature = await SELF.fetch(`${base}/git-receive-pack`, {
      method: "POST",
      headers: { ...authHeader, "Content-Type": "application/x-git-receive-pack-request" },
      body: new Uint8Array(
        concatBytes([
          encodePktLine(`${featureCommit.oid} ${ZERO_OID} refs/heads/feature\0report-status atomic\n`),
          FLUSH_PKT,
        ]),
      ),
    });
    expect(deleteFeature.status).toBe(200);
    expect(new TextDecoder().decode(new Uint8Array(await deleteFeature.arrayBuffer()))).toContain("ok refs/heads/feature");

    const statusAfterDelete = await org.mcp<{ objectCount: number }>("site_inspect", {
      siteId: databaseId,
      section: "git",
    });
    expect(statusAfterDelete.isError).toBe(false);
    expect(statusAfterDelete.body.objectCount).toBe(3);

    // 5. Force-push an unrelated commit with a new 70 KiB blob, then force-push back to a tiny commit -> GC removes old R2 blob.
    const rewriteBigContent = new Uint8Array(72 * 1024);
    for (let i = 0; i < rewriteBigContent.length; i++) rewriteBigContent[i] = (i * 19 + 3) & 0xff;
    const rewriteBigBlob: GitObject = {
      type: "blob",
      oid: hashGitObject("blob", rewriteBigContent),
      content: rewriteBigContent,
    };
    const rewriteTree = makeTree([{ mode: "100644", name: "rewrite.bin", oid: rewriteBigBlob.oid }]);
    const rewriteCommit = makeCommit(rewriteTree.oid, [], "rewritten root\n");

    const forcePush1 = await SELF.fetch(`${base}/git-receive-pack`, {
      method: "POST",
      headers: { ...authHeader, "Content-Type": "application/x-git-receive-pack-request" },
      body: new Uint8Array(
        concatBytes([
          encodePktLine(`${mainCommit.oid} ${rewriteCommit.oid} refs/heads/main\0report-status atomic\n`),
          FLUSH_PKT,
          buildPackfile([rewriteCommit, rewriteTree, rewriteBigBlob]),
        ]),
      ),
    });
    expect(forcePush1.status).toBe(200);
    expect(new TextDecoder().decode(new Uint8Array(await forcePush1.arrayBuffer()))).toContain("ok refs/heads/main");

    // mainCommit's 3 objects were unreferenced and collected; only rewriteCommit's 3 objects remain.
    const statusAfterForcePush = await org.mcp<{ objectCount: number; refs: Array<{ name: string; oid: string }> }>(
      "site_inspect",
      { siteId: databaseId, section: "git" },
    );
    expect(statusAfterForcePush.isError).toBe(false);
    expect(statusAfterForcePush.body.refs).toEqual([{ name: "refs/heads/main", oid: rewriteCommit.oid }]);
    expect(statusAfterForcePush.body.objectCount).toBe(3);

    // Attempting to fetch the force-pushed-away commit is rejected.
    const fetchOrphan = await SELF.fetch(`${base}/git-upload-pack`, {
      method: "POST",
      headers: {
        ...authHeader,
        "Git-Protocol": "version=2",
        "Content-Type": "application/x-git-upload-pack-request",
      },
      body: new Uint8Array(
        concatBytes([
          encodePktLine("command=fetch\n"),
          DELIM_PKT,
          encodePktLine(`want ${mainCommit.oid}\n`),
          encodePktLine("done\n"),
          FLUSH_PKT,
        ]),
      ),
    });
    expect(fetchOrphan.status).toBeGreaterThanOrEqual(400);
  });

  it("serves hosted sites directly from refs/flamingo/deploy and refs/heads/main (binary inline, >64 KiB R2 streaming, SPA, redirects, ETag, OrgDO sync, GC)", async () => {
    const org = await setupOrg("git-site-serving");
    const { databaseId } = await org.createDatabase("git-live-site");
    const authHeader = { Authorization: `Bearer ${org.accessToken}` };
    const orgStub = env.ORG_DO.getByName(doNames.org(org.orgId));

    // 1. Push source site to refs/heads/main under `pages/` (fallback when refs/flamingo/deploy is absent)
    const mainPush = await deployTestSiteHttp(SELF.fetch.bind(SELF), {
      origin: ORIGIN,
      orgId: org.orgId,
      databaseId,
      headers: authHeader,
      ref: "refs/heads/main",
      files: {
        "flamingo.jsonc": JSON.stringify({ site: { dir: "web" } }),
        "web/index.html": "<!doctype html><h1>From Main Branch</h1>",
        "web/about.html": "<!doctype html><h1>About Main</h1>",
      },
    });

    // OrgDO site summary immediately updated on gitReceivePack!
    const metaAfterMain = await orgStub.getDatabaseMeta(databaseId);
    expect(metaAfterMain).toMatchObject({
      hasSite: true,
      siteRoute: "/",
    });

    const fetchSandboxPage = async (routePath: string, headers: Record<string, string> = {}) => {
      const shellRes = await SELF.fetch(`${ORIGIN}/sites/${org.orgId}/${databaseId}${routePath}`, {
        headers: authHeader,
        redirect: "manual",
      });
      if (shellRes.status === 302) {
        const loc = shellRes.headers.get("Location")!;
        return SELF.fetch(`${ORIGIN}${loc}`, { headers });
      }
      expect(shellRes.status, `shell ${routePath}`).toBe(200);
      const shellHtml = await shellRes.text();
      const cfg = JSON.parse(
        /<script type="application\/json" id="flamingo-shell-config">(.*?)<\/script>/.exec(shellHtml)![1]!,
      ) as { sandboxBase: string; chrome: boolean };
      const res = await SELF.fetch(`${ORIGIN}${cfg.sandboxBase}${routePath}`, { headers });
      return Object.assign(res, { shellChrome: cfg.chrome });
    };

    const mainHome = await fetchSandboxPage("/");
    expect(mainHome.status).toBe(200);
    expect(await mainHome.text()).toContain("From Main Branch");
    const mainAbout = await fetchSandboxPage("/about");
    expect(mainAbout.status).toBe(200);
    expect(await mainAbout.text()).toContain("About Main");

    // 2. Push compiled site to refs/flamingo/deploy — overrides refs/heads/main!
    // Include an inline binary PNG (<= 64 KiB) AND a large R2-backed JS bundle (> 64 KiB).
    const smallPng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const largeJs = `// large bundle\nconst payload = "${"A".repeat(70_000)}";\nexport default payload;\n`;
    const deployPush = await deployTestSiteHttp(SELF.fetch.bind(SELF), {
      origin: ORIGIN,
      orgId: org.orgId,
      databaseId,
      headers: authHeader,
      ref: "refs/flamingo/deploy",
      files: {
        "index.html": "<!doctype html><h1>From Deploy Ref</h1>",
        "logo.png": smallPng,
        "bundle.js": largeJs,
      },
      manifest: {
        sourceCommit: mainPush.commitOid,
        spa: true,
        hideChrome: true,
        cacheControl: "max-age=600",
        redirects: { "/old": "/new-home" },
      },
    });
    expect(deployPush.commitOid).toMatch(/^[0-9a-f]{40}$/);

    // Deploy ref takes precedence over main, honors hideChrome + cacheControl + ETag + 304
    const deployHome = await fetchSandboxPage("/");
    expect(deployHome.status).toBe(200);
    expect((deployHome as Response & { shellChrome?: boolean }).shellChrome).toBe(false);
    expect(deployHome.headers.get("Cache-Control")).toBe("private, no-cache");
    const homeEtag = deployHome.headers.get("ETag")!;
    expect(homeEtag).toBeTruthy();
    expect(await deployHome.text()).toContain("From Deploy Ref");

    const home304 = await fetchSandboxPage("/", { "If-None-Match": homeEtag });
    expect(home304.status).toBe(304);

    // Inline binary PNG served cleanly via bodyBytes
    const pngRes = await fetchSandboxPage("/logo.png");
    expect(pngRes.status).toBe(200);
    expect(pngRes.headers.get("Content-Type")).toBe("image/png");
    expect(new Uint8Array(await pngRes.arrayBuffer())).toEqual(smallPng);

    // Large > 64 KiB R2-backed JS blob streamed directly from R2 (with HTTP Range / 206 support for media scrubbing)
    const jsRes = await fetchSandboxPage("/bundle.js");
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get("Content-Type")).toBe("application/javascript; charset=utf-8");
    expect(jsRes.headers.get("Accept-Ranges")).toBe("bytes");
    expect(await jsRes.text()).toBe(largeJs);

    const jsRangeRes = await fetchSandboxPage("/bundle.js", { Range: "bytes=0-63" });
    expect(jsRangeRes.status).toBe(206);
    expect(jsRangeRes.headers.get("Accept-Ranges")).toBe("bytes");
    expect(jsRangeRes.headers.get("Content-Range")).toBe(`bytes 0-63/${Buffer.byteLength(largeJs)}`);
    expect(jsRangeRes.headers.get("Content-Length")).toBe("64");
    expect(await jsRangeRes.text()).toBe(largeJs.slice(0, 64));

    const jsRangeOob = await fetchSandboxPage("/bundle.js", { Range: `bytes=${Buffer.byteLength(largeJs)}-` });
    expect(
      { status: jsRangeOob.status, contentRange: jsRangeOob.headers.get("Content-Range"), len: jsRangeOob.headers.get("Content-Length"), acceptRanges: jsRangeOob.headers.get("Accept-Ranges") },
    ).toEqual({ status: 416, contentRange: `bytes */${Buffer.byteLength(largeJs)}`, len: null, acceptRanges: "bytes" });

    // SPA fallback serves index.html for client routes, but returns 404 for missing static assets
    const spaRoute = await fetchSandboxPage("/dashboard/settings");
    expect(spaRoute.status).toBe(200);
    expect(await spaRoute.text()).toContain("From Deploy Ref");

    const missingAsset = await SELF.fetch(`${ORIGIN}/sites/${org.orgId}/${databaseId}/missing.js`, {
      headers: authHeader,
    });
    expect(missingAsset.status).toBe(404);

    // Declarative redirect from .flamingo-deploy.json
    const redir = await SELF.fetch(`${ORIGIN}/sites/${org.orgId}/${databaseId}/old`, {
      headers: authHeader,
      redirect: "manual",
    });
    expect(redir.status).toBe(308);
    expect(redir.headers.get("Location")).toBe(`/sites/${org.orgId}/${databaseId}/new-home`);

    // 3. Triggering Git GC (by pushing and deleting a scratch branch) preserves all objects reachable from refs/flamingo/deploy!
    const scratchPush = await deployTestSiteHttp(SELF.fetch.bind(SELF), {
      origin: ORIGIN,
      orgId: org.orgId,
      databaseId,
      headers: authHeader,
      ref: "refs/heads/scratch-gc",
      files: { "temp.txt": "ephemeral" },
    });
    const deleteScratch = await SELF.fetch(
      `${ORIGIN}/v1/orgs/${org.orgId}/sites/${databaseId}/git/git-receive-pack`,
      {
        method: "POST",
        headers: { ...authHeader, "Content-Type": "application/x-git-receive-pack-request" },
        body: new Uint8Array(
          concatBytes([
            encodePktLine(`${scratchPush.commitOid} ${ZERO_OID} refs/heads/scratch-gc\0report-status atomic\n`),
            FLUSH_PKT,
          ]),
        ),
      },
    );
    expect(deleteScratch.status).toBe(200);
    const stillLive = await fetchSandboxPage("/bundle.js");
    expect(stillLive.status).toBe(200);
    expect(await stillLive.text()).toBe(largeJs);
  });
});
