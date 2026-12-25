import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readSiteFile } from "../src/browser/shell/site-files.ts";

const ORIGIN = "https://flamingo.example";
const BASE = "/sandbox/token";

describe("reading a file for the sandboxed page", () => {
  const fetched = vi.fn<typeof fetch>();
  const read = (path: string) => readSiteFile(new URL(path, ORIGIN).href, BASE);

  beforeEach(() => {
    vi.stubGlobal("location", { origin: ORIGIN });
    vi.stubGlobal("fetch", fetched.mockImplementation(async () => new Response(new Uint8Array([1, 2, 3]))));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    fetched.mockReset();
  });

  it("reads the site's files and assets, without the viewer's session", async () => {
    expect(await read(`${BASE}/models/chair.glb`)).toEqual(new Uint8Array([1, 2, 3]));
    await read("/v1/assets/get/one?signature=two");
    expect(fetched.mock.calls.map(([url, init]) => [String(url), init])).toEqual([
      [`${ORIGIN}${BASE}/models/chair.glb`, { credentials: "omit", redirect: "error" }],
      [`${ORIGIN}/v1/assets/get/one?signature=two`, { credentials: "omit", redirect: "error" }],
    ]);
  });

  it.each([
    "/console",
    "/v1/orgs/org_1/sites",
    "/v1/assets/get/../../orgs/org_1/sites",
    `${BASE}/%2e%2e/other/secret.json`,
    "/sandbox/token-of-another/index.html",
    "https://elsewhere.example/sandbox/token/chair.glb",
    "data:text/plain,Hi",
  ])("asks for nothing else: %s", async (path) => {
    await expect(read(path)).rejects.toMatchObject({ code: "INVALID_QUERY", hint: expect.stringContaining("site.fetch()") });
    expect(fetched).not.toHaveBeenCalled();
  });

  it("says when there is no such file, and when it is too large", async () => {
    fetched.mockResolvedValueOnce(new Response("", { status: 404 }));
    await expect(read(`${BASE}/table.glb`)).rejects.toThrow("There is no file at '/table.glb' (HTTP 404).");
    fetched.mockResolvedValueOnce(new Response("", { headers: { "Content-Length": String(65 * 1024 * 1024) } }));
    await expect(read(`${BASE}/city.glb`)).rejects.toMatchObject({ code: "ASSET_TOO_LARGE" });
  });
});
