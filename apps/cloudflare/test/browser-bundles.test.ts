import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

/** What browsers download with every hosted page, as the built Worker serves it. */
const SCRIPTS = ["client.js", "ui.js", "shell.js", "embed.js", "page-bridge.js"] as const;
const MAX_CLIENT_GZIP_BYTES = 45 * 1024;

async function script(name: string): Promise<string> {
  const response = await SELF.fetch(`https://flamingo.test/__flamingo/${name}`);
  expect(response.status).toBe(200);
  return response.text();
}

async function gzipSize(text: string): Promise<number> {
  const zipped = new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"));
  return (await new Response(zipped).arrayBuffer()).byteLength;
}

describe("scripts hosted pages load", () => {
  // Every schema keeps its internals in a `_zod` property, a name minifiers leave alone. If this
  // fails, move what the script imports from `@flamingo/protocol` into a module without schemas.
  it.each(SCRIPTS)("%s has no schema library in it", async (name) => {
    expect((await script(name)).includes("_zod")).toBe(false);
  });

  it("keeps client.js small", async () => {
    expect(await gzipSize(await script("client.js"))).toBeLessThanOrEqual(MAX_CLIENT_GZIP_BYTES);
  });
});
