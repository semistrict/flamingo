import { act, render, screen } from "@testing-library/react";
import { Suspense, use, useState, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { BoxGeometry, Mesh, MeshStandardMaterial } from "three";
import { GLTFExporter } from "three/addons/exporters/GLTFExporter.js";
import { Scene } from "../src/3d/index.ts";
import { Guard } from "../src/3d/guard.tsx";
import { parseModel, readModel } from "../src/3d/load-model.ts";
import { sharedModel, type ModelSource } from "../src/3d/shared-model.ts";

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
    const meshOf = (model: Awaited<ReturnType<typeof parseModel>>) => model.getObjectByProperty("type", "Mesh") as Mesh<BoxGeometry, MeshStandardMaterial>;
    const model = meshOf(await parseModel(await readModel({ readFile }, "https://site.example/chair.glb")));
    expect(readFile).toHaveBeenCalledWith("https://site.example/chair.glb");
    expect([model.material.name, model.castShadow, model.geometry.getAttribute("position").count]).toEqual(["wood", true, 24]);
    expect(meshOf(await parseModel(await readModel({ readFile }, new Blob([bytes])))).material.name).toBe("wood");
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

  it("that cannot be read is loaded once, says why, and makes way for another", async () => {
    const files: Record<string, () => Promise<Uint8Array>> = {
      "note.glb": async () => new TextEncoder().encode("not a model, but long enough"),
      "chair.glb": file,
    };
    const readFile = vi.fn((url: string) => files[url]!());
    const show = await shown(<Viewer><Part site={{ readFile }} src="note.glb" /></Viewer>);
    expect((await screen.findByRole("alert")).textContent).toMatch(/is not a \.glb file/);
    // The page around it changes, as one with live data does.
    await show(<Viewer><Part site={{ readFile }} src="note.glb" /></Viewer>);
    await pause();
    expect(screen.getByRole("alert")).toBeDefined();
    expect(readFile).toHaveBeenCalledOnce();

    await show(<Viewer><Part site={{ readFile }} src="chair.glb" /></Viewer>);
    expect(await screen.findByText("Shown")).toBeDefined();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("that did not arrive is asked for again only when the page changes", async () => {
    const bytes = await file();
    const readFile = vi.fn(async () => bytes).mockRejectedValueOnce(new Error("The connection was lost"));
    const show = await shown(<Viewer><Part site={{ readFile }} src="lamp.glb" /></Viewer>);
    expect((await screen.findByRole("alert")).textContent).toBe("The connection was lost");
    await pause();
    expect(readFile).toHaveBeenCalledOnce();
    await show(<Viewer><Part site={{ readFile }} src="lamp.glb" /></Viewer>);
    expect(await screen.findByText("Shown")).toBeDefined();
    expect(readFile).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["another file", async () => new TextEncoder().encode("solid cube, as in an .stl file"), /is not a \.glb file/],
    ["a damaged one", async () => glb({ scene: 0, scenes: [{ nodes: [7] }] }), /may be damaged/],
    ["cut off", async () => (await file()).subarray(0, 60), /may be damaged/],
    ["one compressed with Draco", async () => glb({ extensionsUsed: ["KHR_draco_mesh_compression"] }), /compressed with Draco.*Meshopt/],
  ])("that is %s says what to do", async (_what, bytes, message) => {
    await expect(parseModel(await bytes())).rejects.toThrow(message);
  });
});

/** What a `<Scene>` does with what is in it, without the graphics. */
function Viewer({ children }: { children: ReactNode }) {
  const [problem, setProblem] = useState<Error | null>(null);
  return (
    <>
      <Guard onProblem={setProblem} shows={children}>
        <Suspense fallback="Loading">{children}</Suspense>
      </Guard>
      {problem ? <p role="alert">{problem.message}</p> : null}
    </>
  );
}

/** Shows it, and gives what shows another. What waits with `use()` goes on in tests only within an awaited `act`. */
async function shown(viewer: ReactNode) {
  const { rerender } = await act(async () => render(viewer));
  return (next: ReactNode) => act(async () => rerender(next));
}

function Part({ site, src }: { site: Parameters<typeof sharedModel>[0]; src: string }) {
  return use(sharedModel(site, src)) ? "Shown" : null;
}

/** Long enough for a load without end to go round many times. */
const pause = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 100)));

/** A `.glb` file that has nothing but its description. */
function glb(description: object): Uint8Array {
  const text = JSON.stringify({ asset: { version: "2.0" }, ...description });
  const json = new TextEncoder().encode(text.padEnd(Math.ceil(text.length / 4) * 4));
  const file = new Uint8Array(20 + json.length);
  new Uint32Array(file.buffer, 0, 5).set([0x46546c67, 2, file.length, json.length, 0x4e4f534a]);
  file.set(json, 20);
  return file;
}
