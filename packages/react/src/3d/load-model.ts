import type { FlamingoSite } from "@flamingo/client";
import { TextureLoader, type Object3D } from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";

/** The bytes of a file. A page has no network, so they come by way of Flamingo. */
export async function readModel(site: Pick<FlamingoSite, "readFile">, src: string | Blob): Promise<Uint8Array> {
  return typeof src === "string" ? site.readFile(src) : new Uint8Array(await src.arrayBuffer());
}

/** The model in a `.glb` file. Why there is none is for whoever chose the file, who may not have made the app. */
export async function parseModel(bytes: Uint8Array): Promise<Object3D> {
  const extensions = extensionsOf(bytes);
  if (extensions.includes("KHR_draco_mesh_compression")) {
    throw new Error("This model is compressed with Draco, which cannot be shown here. Export it without, or compress it with Meshopt: npx @gltf-transform/cli meshopt in.glb out.glb");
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
  const { scene } = await loader.parseAsync(bytes.slice().buffer, "").catch((cause: unknown) => {
    throw damaged(cause);
  });
  scene.traverse((part) => Object.assign(part, { castShadow: true, receiveShadow: true }));
  return scene;
}

const GLB = 0x46546c67;
const HEADER = 20;

/** The extensions of glTF a file uses. In a `.glb`, a header and JSON that describes it come first. */
function extensionsOf(bytes: Uint8Array): string[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.byteLength < HEADER || view.getUint32(0, true) !== GLB) {
    throw new Error("This is not a .glb file. Blender and other programs export them as “glTF Binary”.");
  }
  const json = new TextDecoder().decode(bytes.subarray(HEADER, HEADER + view.getUint32(12, true)));
  try {
    return (JSON.parse(json) as { extensionsUsed?: string[] }).extensionsUsed ?? [];
  } catch (cause) {
    throw damaged(cause);
  }
}

/** What the loader says of such a file is about its own code: "Cannot read properties of undefined". */
function damaged(cause: unknown): Error {
  return new Error("This .glb file cannot be read, and may be damaged. Export or upload it again.", { cause });
}
