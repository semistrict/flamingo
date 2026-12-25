import { describe, expect, it } from "vitest";
import { decodeSiteBuildFiles, encodeSiteBuildFiles, SiteBuildCreateSchema } from "./site-builds.ts";

describe("site build uploads", () => {
  const files = [
    { hash: "00ff".repeat(16), content: new Uint8Array([1, 2, 3]) },
    { hash: "ab".repeat(32), content: new Uint8Array() },
  ];

  it("reads back the file contents it wrote", () => {
    expect(decodeSiteBuildFiles(encodeSiteBuildFiles(files))).toEqual(files);
    expect(decodeSiteBuildFiles(new Uint8Array())).toEqual([]);
  });

  it("refuses contents cut short, in the header or in a file", () => {
    const body = encodeSiteBuildFiles(files);
    expect(() => decodeSiteBuildFiles(body.subarray(0, body.byteLength - 1))).toThrow("cut short");
    expect(() => decodeSiteBuildFiles(body.subarray(0, 37))).toThrow("cut short");
  });

  it("refuses paths that leave the site", () => {
    const build = (path: string) =>
      SiteBuildCreateSchema.safeParse({ sourceCommit: "a".repeat(40), files: [{ path, hash: "a".repeat(64), size: 1 }] });
    expect(build("assets/app.js").success).toBe(true);
    for (const path of ["../x", "/x", "a//b", "a/./b", ""]) expect(build(path).success).toBe(false);
  });

  it("takes a compiled app only with the files it names", () => {
    const build = (app: object) =>
      SiteBuildCreateSchema.safeParse({
        sourceCommit: "a".repeat(40),
        settings: { app },
        files: ["app.jsx", "app.css"].map((path) => ({ path, hash: "a".repeat(64), size: 1 })),
      });
    expect(build({ entry: "app.jsx", modules: ["app.jsx"], styles: ["app.css"] }).success).toBe(true);
    expect(build({ entry: "app.jsx", modules: ["app.jsx", "row.jsx"], styles: [] }).success).toBe(false);
  });
});
