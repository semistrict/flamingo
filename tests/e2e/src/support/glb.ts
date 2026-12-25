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
  const text = Buffer.from(json.padEnd(Math.ceil(json.length / 4) * 4));
  const chunk = (type: string, data: Buffer) => Buffer.concat([uint32(data.length), Buffer.from(type), data]);
  const chunks = Buffer.concat([chunk("JSON", text), chunk("BIN\0", Buffer.from(corners.buffer))]);
  return Buffer.concat([Buffer.from("glTF"), uint32(2), uint32(12 + chunks.length), chunks]);
}

function uint32(value: number): Buffer {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32LE(value);
  return bytes;
}
