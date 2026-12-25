import type { FlamingoSite } from "@flamingo/client";
import { TextureLoader, type Object3D } from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { authorError } from "../author-error.ts";

/** Reads a `.glb` file. A page has no network, so its bytes come by way of Flamingo. */
export async function loadModel(site: Pick<FlamingoSite, "readFile">, src: string | Blob): Promise<Object3D> {
  const bytes = typeof src === "string" ? await site.readFile(src) : new Uint8Array(await src.arrayBuffer());
  const extensions = extensionsOf(bytes);
  if (extensions.includes("KHR_draco_mesh_compression")) {
    throw authorError("This model is compressed with Draco, which <Model> cannot read. Export it without, or compress it with Meshopt: npx @gltf-transform/cli meshopt in.glb out.glb");
  }

  const loader = new GLTFLoader();
  if (extensions.some((name) => name.endsWith("_meshopt_compression"))) {
    const { MeshoptDecoder } = await import("three/addons/libs/meshopt_decoder.module.js");
    loader.setMeshoptDecoder(MeshoptDecoder);
  }
  loader.register((parser) => {
    // It would fetch() the pictures in the file, which a page may not do. An <img> may show them.
    Object.assign(parser, { textureLoader: new TextureLoader(parser.options.manager) });
    return { name: "flamingo-pictures" };
  });
  const { scene } = await loader.parseAsync(bytes.slice().buffer, "");
  scene.traverse((part) => Object.assign(part, { castShadow: true, receiveShadow: true }));
  return scene;
}

const GLB = 0x46546c67;
const HEADER = 20;

/** The extensions of glTF a file uses. In a `.glb`, a header and JSON that describes it come first. */
function extensionsOf(bytes: Uint8Array): string[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.byteLength < HEADER || view.getUint32(0, true) !== GLB) throw authorError("<Model> shows .glb files, and this is none. Blender and other programs export them as “glTF Binary”.");
  const json = new TextDecoder().decode(bytes.subarray(HEADER, HEADER + view.getUint32(12, true)));
  return (JSON.parse(json) as { extensionsUsed?: string[] }).extensionsUsed ?? [];
}
