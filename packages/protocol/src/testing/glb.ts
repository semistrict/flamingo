/** A `.glb` file as Blender would export it, with one triangle that looks towards where a `<Scene>` is seen from. */
export function triangleGlb(): Uint8Array {
  const corners = new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]);
  const json = JSON.stringify({
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: "VEC3", min: [0, 0, 0], max: [1, 1, 1] }],
    bufferViews: [{ buffer: 0, byteLength: corners.byteLength }],
    buffers: [{ byteLength: corners.byteLength }],
  });
  const text = new TextEncoder().encode(json.padEnd(Math.ceil(json.length / 4) * 4));
  const chunks = [...chunk("JSON", text), ...chunk("BIN\0", new Uint8Array(corners.buffer))];
  return new Uint8Array([...ascii("glTF"), ...uint32(2), ...uint32(12 + chunks.length), ...chunks]);
}

const ascii = (text: string) => new TextEncoder().encode(text);
const uint32 = (value: number) => new Uint8Array(new Uint32Array([value]).buffer);
const chunk = (type: string, data: Uint8Array) => [...uint32(data.length), ...ascii(type), ...data];
