import { createHash } from "node:crypto";
import {
  decodeSiteBuildFiles,
  FlamingoError,
  MAX_SITE_BUILD_FILE_BYTES,
  MAX_SITE_BUILD_UPLOAD_BYTES,
  SiteBuildCreateSchema,
  type SiteBuildInfo,
} from "@flamingo/protocol";
import { describe, expect, it } from "vitest";
import type { SiteFile } from "@flamingo/site-build";
import { publishSiteBuild, siteBuildsApi, uploadSiteBuild, type SiteBuildUpload } from "./upload-build.ts";

const COMMIT = "a".repeat(40);
const SITE_API = "https://flamingo.test/v1/orgs/org_1/sites/site_1";

const file = (path: string, content: string | Uint8Array<ArrayBuffer>): SiteFile => ({
  path,
  bytes: typeof content === "string" ? new TextEncoder().encode(content) : content,
});
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const errorResponse = (err: FlamingoError) => Response.json(err.toEnvelope(), { status: err.status });

/** A site's build endpoints, keeping contents by hash as the server does. */
function fakeSite(options: { has?: Uint8Array[]; onCreate?: () => Response; onFiles?: (request: number) => Response | null } = {}) {
  const stored = new Set((options.has ?? []).map(sha256));
  const requests: string[] = [];
  const uploads: Array<{ bytes: number; files: number }> = [];
  const state = { listed: [] as string[], published: false, underWay: 0, mostUnderWay: 0, created: null as unknown };

  const fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const path = String(input).slice(SITE_API.length);
    requests.push(path);
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer tok");
    if (path === "/builds") {
      if (options.onCreate) return options.onCreate();
      const body = SiteBuildCreateSchema.parse(JSON.parse(String(init!.body)));
      state.created = body;
      state.listed = body.files.map((f) => f.hash);
      return Response.json(
        { buildId: "bld_1", missing: [...new Set(state.listed)].filter((hash) => !stored.has(hash)) },
        { status: 201 },
      );
    }
    if (path === "/builds/bld_1/files") {
      state.mostUnderWay = Math.max(state.mostUnderWay, ++state.underWay);
      await new Promise((resolve) => setTimeout(resolve, 1));
      state.underWay--;
      const body = init!.body as Uint8Array;
      const files = decodeSiteBuildFiles(body);
      uploads.push({ bytes: body.byteLength, files: files.length });
      const refusal = options.onFiles?.(uploads.length);
      if (refusal) return refusal;
      for (const { hash, content } of files) {
        expect(sha256(content)).toBe(hash);
        stored.add(hash);
      }
      return Response.json({ stored: files.length });
    }
    if (path === "/builds/bld_1/publish") {
      expect(state.listed.filter((hash) => !stored.has(hash))).toEqual([]);
      state.published = true;
      return Response.json({ id: "bld_1", sourceCommit: COMMIT, live: true, fileCount: state.listed.length } as SiteBuildInfo);
    }
    throw new Error(`Unexpected request ${path}`);
  };
  return { fetch, requests, uploads, state };
}

const upload = (site: { fetch: typeof globalThis.fetch }, files: SiteFile[], rest: Partial<SiteBuildUpload> = {}) =>
  uploadSiteBuild({
    siteApiUrl: SITE_API,
    token: "tok",
    sourceCommit: COMMIT,
    files,
    fetch: site.fetch,
    retryDelayMs: () => 0,
    ...rest,
  });

describe("uploadSiteBuild", () => {
  it("names the files, commit and settings, and sends what is missing once", async () => {
    const site = fakeSite({ has: [new TextEncoder().encode("old")] });
    const build = await upload(site, [file("index.html", "new"), file("assets/a.css", "old"), file("copy.html", "new")], {
      force: true,
      forPush: true,
      clean: true,
      settings: { spa: false, theme: undefined },
    });
    expect(site.state.created).toEqual({
      sourceCommit: COMMIT,
      force: true,
      forPush: true,
      clean: true,
      settings: { spa: false },
      files: [
        { path: "index.html", hash: sha256(Buffer.from("new")), size: 3 },
        { path: "assets/a.css", hash: sha256(Buffer.from("old")), size: 3 },
        { path: "copy.html", hash: sha256(Buffer.from("new")), size: 3 },
      ],
    });
    expect(build).toEqual({ id: "bld_1", fileCount: 3, uploadedFiles: 1, uploadedBytes: 3 });
    expect(site.state.published).toBe(false);
  });

  it("sends nothing when the site has every content", async () => {
    const site = fakeSite({ has: [new TextEncoder().encode("same")] });
    const build = await upload(site, [file("index.html", "same")]);
    expect(site.requests).toEqual(["/builds"]);
    expect(build).toMatchObject({ uploadedFiles: 0, uploadedBytes: 0 });
  });

  it("packs many small files into few requests", async () => {
    const site = fakeSite();
    const files = Array.from({ length: 2_000 }, (_, i) => file(`pages/${i}.html`, `page ${i}`));
    await upload(site, files);
    expect(site.uploads).toHaveLength(1);
    expect(site.uploads[0]!.files).toBe(2_000);
  });

  it("keeps requests of the largest files within the limit, several under way at once", async () => {
    const site = fakeSite();
    const largest = Array.from({ length: 13 }, (_, i) => file(`${i}.bin`, new Uint8Array(MAX_SITE_BUILD_FILE_BYTES).fill(i)));
    await upload(site, largest);
    // Four would fit but for their headers.
    expect(site.uploads.map((u) => u.files).sort()).toEqual([1, 3, 3, 3, 3]);
    expect(Math.max(...site.uploads.map((u) => u.bytes))).toBeLessThanOrEqual(MAX_SITE_BUILD_UPLOAD_BYTES);
    expect(site.state.mostUnderWay).toBeGreaterThan(1);
  });

  it("sends a request again that failed in passing", async () => {
    const site = fakeSite({ onFiles: (n) => (n === 1 ? new Response("bad gateway", { status: 502 }) : null) });
    await upload(site, [file("index.html", "x")]);
    expect(site.uploads).toHaveLength(2);
  });

  it("passes the server's error on when contents cannot be sent", async () => {
    const refusal = new FlamingoError("STORAGE_LIMIT_EXCEEDED", "The site is full.", { hint: "Delete something." });
    const site = fakeSite({ onFiles: () => errorResponse(refusal) });
    await expect(upload(site, [file("index.html", "x")])).rejects.toMatchObject({
      code: "STORAGE_LIMIT_EXCEEDED",
      message: "The site is full.",
      hint: "Delete something.",
    });
    expect(site.uploads).toHaveLength(1);
  });

  it("says how to go on when the network is gone", async () => {
    const site = fakeSite();
    const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const res = await site.fetch(input, init);
      if (String(input).endsWith("/files")) throw new TypeError("fetch failed", { cause: new Error("ECONNRESET") });
      return res;
    };
    await expect(upload({ fetch }, [file("index.html", "x")])).rejects.toMatchObject({
      code: "UPSTREAM_UNAVAILABLE",
      message: expect.stringContaining("ECONNRESET"),
      hint: expect.stringContaining("flamingo deploy"),
    });
    expect(site.uploads).toHaveLength(3);
  });

  it("advises to rebase or force when a newer commit is live", async () => {
    const conflict = new FlamingoError("VERSION_CONFLICT", "The live commit is not an ancestor.", { details: { live: "b" } });
    const site = fakeSite({ onCreate: () => errorResponse(conflict) });
    await expect(upload(site, [file("index.html", "x")])).rejects.toMatchObject({
      code: "VERSION_CONFLICT",
      message: "The live commit is not an ancestor.",
      details: { live: "b" },
      hint: expect.stringMatching(/git pull --rebase.*--force/),
    });
    expect(site.requests).toEqual(["/builds"]);
  });
});

describe("publishSiteBuild", () => {
  it("makes an uploaded build live, at the site of the Git repository", async () => {
    const site = fakeSite();
    const { id } = await upload(site, [file("index.html", "x")]);
    const api = siteBuildsApi(`${SITE_API}/git`, { token: "tok", fetch: site.fetch });
    expect(await publishSiteBuild(api, id)).toMatchObject({ id, live: true });
    expect(site.state.published).toBe(true);
  });
});
