import { build } from "esbuild";
import { describe, expect, it } from "vitest";

/** Hosted pages download the client on every load: browsers do not cache scripts in their sandboxed frame. */
const MAX_GZIP_BYTES = 45 * 1024;

async function gzipSize(bytes: BlobPart): Promise<number> {
  const zipped = new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip"));
  return (await new Response(zipped).arrayBuffer()).byteLength;
}

/**
 * esbuild, not the Worker's Vite: Vite inlines constants, which hides an import from a module that
 * also holds schemas until something other than a constant is imported from it. Pages bundled by
 * their own authors get no such help. The Worker's tests check the script it serves.
 */
describe("the client bundled for browsers", () => {
  it("has no schema library in it and stays small", async () => {
    const { metafile, outputFiles } = await build({
      entryPoints: [new URL("./index.ts", import.meta.url).pathname],
      bundle: true,
      format: "esm",
      platform: "browser",
      target: "es2022",
      minify: true,
      write: false,
      metafile: true,
      outdir: "out",
    });
    const [output] = Object.values(metafile.outputs);
    const bundled = Object.entries(output!.inputs).filter(([, { bytesInOutput }]) => bytesInOutput > 0).map(([path]) => path);
    expect(bundled.some((path) => path.endsWith("src/site.ts"))).toBe(true);
    // If this fails, move what the client imports from `@flamingo/protocol` into a module without schemas.
    expect(bundled.filter((path) => /node_modules\/zod\//.test(path))).toEqual([]);
    expect(await gzipSize(outputFiles[0]!.contents as Uint8Array<ArrayBuffer>)).toBeLessThanOrEqual(MAX_GZIP_BYTES);
  });
});
