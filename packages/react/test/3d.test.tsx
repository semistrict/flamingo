import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { BoxGeometry, Mesh, MeshStandardMaterial } from "three";
import { GLTFExporter } from "three/addons/exporters/GLTFExporter.js";
import { Scene } from "../src/3d/index.ts";
import { loadModel } from "../src/3d/load-model.ts";
import { sharedModel } from "../src/3d/shared-model.ts";

/** What it looks like, and how it is used, is for `gallery/look.ts`: there is no WebGL here. */
describe("Scene", () => {
  it("says so where there are no 3D graphics, or shows something else", () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    const { rerender } = render(<Scene aria-label="A chair" />);
    expect(screen.getByRole("figure", { name: "A chair" }).textContent).toBe("This browser does not show 3D graphics.");
    rerender(<Scene aria-label="A chair" fallback="A blue chair" />);
    expect(screen.getByRole("figure").textContent).toBe("A blue chair");
  });
});

describe("a model", () => {
  const file = async () => {
    const box = new Mesh(new BoxGeometry(), new MeshStandardMaterial({ name: "wood" }));
    return new Uint8Array((await new GLTFExporter().parseAsync(box, { binary: true })) as ArrayBuffer);
  };

  it("is read by way of Flamingo, or from a file someone chose", async () => {
    const bytes = await file();
    const readFile = vi.fn(async () => bytes);
    const meshOf = (model: Awaited<ReturnType<typeof loadModel>>) => model.getObjectByProperty("type", "Mesh") as Mesh<BoxGeometry, MeshStandardMaterial>;
    const model = meshOf(await loadModel({ readFile }, "https://site.example/chair.glb"));
    expect(readFile).toHaveBeenCalledWith("https://site.example/chair.glb");
    expect([model.material.name, model.castShadow, model.geometry.getAttribute("position").count]).toEqual(["wood", true, 24]);
    expect(meshOf(await loadModel({ readFile }, new Blob([bytes]))).material.name).toBe("wood");
    expect(readFile).toHaveBeenCalledOnce();
  });

  it("is read once, though an asset has another URL each time, and again when that failed", async () => {
    const bytes = await file();
    const readFile = vi.fn(async () => bytes).mockRejectedValueOnce(new Error("The connection was lost"));
    const read = (url: string) => sharedModel({ readFile }, { $asset: "ast_chair", url });
    await expect(read("https://site.example/v1/assets/get/one")).rejects.toThrow("The connection was lost");
    await vi.waitFor(() => expect(read("https://site.example/v1/assets/get/two")).resolves.toBeDefined());
    expect(await read("https://site.example/v1/assets/get/three")).toBe(await read("https://site.example/v1/assets/get/four"));
    expect(readFile.mock.calls).toEqual([["https://site.example/v1/assets/get/one"], ["https://site.example/v1/assets/get/two"]]);
  });

  it.each([
    ["another file", async () => new TextEncoder().encode("solid cube, as in an .stl file"), /shows \.glb files/],
    ["one compressed with Draco", async () => using(await file(), "KHR_draco_mesh_compression"), /compressed with Draco.*Meshopt/],
  ])("that is %s says what to do", async (_what, bytes, message) => {
    await expect(loadModel({ readFile: bytes }, "chair.glb")).rejects.toThrow(message);
  });
});

/** The file, saying that it uses an extension. */
function using(bytes: Uint8Array, extension: string): Uint8Array {
  const json = new TextEncoder().encode(JSON.stringify({ extensionsUsed: [extension] }));
  const file = new Uint8Array(20 + json.length);
  file.set(bytes.subarray(0, 20));
  file.set(json, 20);
  new DataView(file.buffer).setUint32(12, json.length, true);
  return file;
}
