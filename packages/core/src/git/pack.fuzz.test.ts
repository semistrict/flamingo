import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { applyGitDelta } from "./delta.ts";
import { GitProtocolError } from "./errors.ts";
import { hashGitObject, type GitObject, type GitObjectType } from "./objects.ts";
import { parsePackfile } from "./pack.ts";
import { concatBytes, decodePktLines, encodePktLine, encodeSideband, DELIM_PKT, FLUSH_PKT } from "./pkt-line.ts";
import { fuzzParameters, fuzzTimeout } from "./testing.ts";

const TYPE_CODES: Record<GitObjectType, number> = { commit: 1, tree: 2, blob: 3, tag: 4 };
const OFS_DELTA = 6;
const REF_DELTA = 7;

function varint(value: number): number[] {
  const bytes: number[] = [];
  for (let rest = value; ; rest = Math.floor(rest / 128)) {
    if (rest < 128) return [...bytes, rest];
    bytes.push((rest % 128) | 0x80);
  }
}

function entryHeader(type: number, size: number): number[] {
  const rest = Math.floor(size / 16);
  return rest === 0 ? [(type << 4) | size] : [0x80 | (type << 4) | (size % 16), ...varint(rest)];
}

/** A distance back in the pack, as OFS_DELTA writes it (each continuation adds one). */
function offsetVarint(distance: number): number[] {
  const bytes = [distance % 128];
  for (let rest = Math.floor(distance / 128); rest > 0; rest = Math.floor(rest / 128)) {
    rest--;
    bytes.unshift((rest % 128) | 0x80);
  }
  return bytes;
}

type DeltaStep = { insert: Uint8Array } | { from: number; length: number };

function encodeDelta(base: Uint8Array, steps: readonly DeltaStep[]): { delta: Uint8Array; target: Uint8Array } {
  const instructions: number[] = [];
  const parts: Uint8Array[] = [];
  for (const step of steps) {
    if ("insert" in step) {
      if (step.insert.byteLength === 0) continue;
      instructions.push(step.insert.byteLength, ...step.insert);
      parts.push(step.insert);
      continue;
    }
    const from = step.from % (base.byteLength + 1);
    const length = Math.min(step.length, base.byteLength - from);
    if (length === 0) continue;
    const operands: number[] = [];
    let command = 0x80;
    for (let bit = 0; bit < 7; bit++) {
      // 64 KiB is written as no size at all.
      const operand = bit < 4 ? from : length === 0x10000 ? 0 : length;
      const byte = Math.floor(operand / 2 ** (8 * (bit < 4 ? bit : bit - 4))) % 256;
      if (byte === 0) continue;
      command |= 1 << bit;
      operands.push(byte);
    }
    instructions.push(command, ...operands);
    parts.push(base.subarray(from, from + length));
  }
  const target = concatBytes(parts);
  return { delta: Uint8Array.from([...varint(base.byteLength), ...varint(target.byteLength), ...instructions]), target };
}

const stepsArb = fc.array(
  fc.oneof(
    fc.record({ insert: fc.uint8Array({ maxLength: 127 }) }),
    fc.record({ from: fc.nat(), length: fc.oneof(fc.integer({ min: 1, max: 400 }), fc.constantFrom(0xffff, 0x10000, 0x10001, 0xffffff)) }),
  ),
  { maxLength: 8 },
);

const contentArb = fc.oneof(
  fc.uint8Array({ maxLength: 300 }),
  fc.tuple(fc.nat(255), fc.constantFrom(16_383, 16_384, 65_535, 65_536, 65_537, 70_000)).map(([byte, size]) => new Uint8Array(size).map((_, i) => (byte + i * 7) & 0xff)),
);

interface PackPlan {
  whole: Array<{ type: GitObjectType; content: Uint8Array }>;
  deltas: Array<{ base: number; steps: DeltaStep[]; byOffset: boolean }>;
  /** Where each entry goes: a delta on an object ID may come before its base. */
  order: number[];
  level: number;
  /** Bases left out of the pack as already in the repository. */
  external: number;
}

const planArb: fc.Arbitrary<PackPlan> = fc.record({
  whole: fc.array(fc.record({ type: fc.constantFrom<GitObjectType>("commit", "tree", "blob", "tag"), content: contentArb }), { minLength: 1, maxLength: 6 }),
  deltas: fc.array(fc.record({ base: fc.nat(), steps: stepsArb, byOffset: fc.boolean() }), { maxLength: 20 }),
  order: fc.array(fc.nat(), { minLength: 26, maxLength: 26 }),
  level: fc.integer({ min: 0, max: 9 }),
  external: fc.nat(2),
});

interface BuiltPack {
  body: Uint8Array;
  objects: GitObject[];
  external: Map<string, GitObject>;
}

function buildPack(plan: PackPlan): BuiltPack {
  const makeObject = (type: GitObjectType, content: Uint8Array): GitObject => ({ oid: hashGitObject(type, content), type, content });
  const all: Array<{ object: GitObject; base?: number; delta?: Uint8Array; byOffset?: boolean }> = plan.whole.map(
    ({ type, content }) => ({ object: makeObject(type, content) }),
  );
  for (const { base, steps, byOffset } of plan.deltas) {
    const index = base % all.length;
    const from = all[index]!.object;
    const { delta, target } = encodeDelta(from.content, steps);
    all.push({ object: makeObject(from.type, target), base: index, delta, byOffset });
  }

  const isExternal = (index: number) => index < Math.min(plan.external, plan.whole.length - 1);
  const written = all.map((_, i) => i).filter((i) => !isExternal(i)).sort((a, b) => plan.order[a]! - plan.order[b]!);
  const chunks: Uint8Array[] = [new Uint8Array(12)];
  const offsets = new Map<number, number>();
  let offset = 12;
  for (const index of written) {
    const { object, base, delta, byOffset } = all[index]!;
    offsets.set(index, offset);
    const data = delta ?? object.content;
    const baseOffset = base === undefined ? undefined : offsets.get(base);
    const header =
      base === undefined
        ? entryHeader(TYPE_CODES[object.type], data.byteLength)
        : byOffset && baseOffset !== undefined
          ? [...entryHeader(OFS_DELTA, data.byteLength), ...offsetVarint(offset - baseOffset)]
          : [...entryHeader(REF_DELTA, data.byteLength), ...Buffer.from(all[base]!.object.oid, "hex")];
    const entry = concatBytes([Uint8Array.from(header), new Uint8Array(deflateSync(data, { level: plan.level }))]);
    chunks.push(entry);
    offset += entry.byteLength;
  }
  const body = concatBytes(chunks);
  body.set(Buffer.from("PACK"));
  new DataView(body.buffer).setUint32(4, 2);
  new DataView(body.buffer).setUint32(8, written.length);
  return {
    body,
    objects: written.map((i) => all[i]!.object),
    external: new Map(all.filter((_, i) => isExternal(i)).map(({ object }) => [object.oid, object])),
  };
}

const seal = (body: Uint8Array) => concatBytes([body, new Uint8Array(createHash("sha1").update(body).digest())]);
const oids = (objects: Iterable<GitObject>) => [...new Set([...objects].map((o) => `${o.type} ${o.oid}`))].sort();
const readExternal = (pack: BuiltPack) => ({ resolveExternalBase: (oid: string) => pack.external.get(oid) ?? null });

const damageArb = fc.array(
  fc.record({ kind: fc.constantFrom("set", "insert", "remove", "cut"), at: fc.nat(), value: fc.nat(255) }),
  { minLength: 1, maxLength: 4 },
);

function damage(bytes: Uint8Array, damages: ReadonlyArray<{ kind: string; at: number; value: number }>): Uint8Array {
  let out: Buffer = Buffer.from(bytes);
  for (const { kind, at, value } of damages) {
    const index = at % (out.length + 1);
    const rest = { set: 1, insert: 0, remove: value, cut: out.length }[kind]!;
    out = Buffer.concat([out.subarray(0, index), Buffer.from(kind === "set" || kind === "insert" ? [value] : []), out.subarray(index + rest)]);
  }
  return new Uint8Array(out);
}

describe("fuzzing packs", { timeout: fuzzTimeout(60_000) }, () => {
  it("reads any graph of whole objects and deltas, in any order", async () => {
    await fc.assert(
      fc.asyncProperty(planArb, async (plan) => {
        const pack = buildPack(plan);
        expect(oids(await parsePackfile(seal(pack.body), readExternal(pack)))).toEqual(oids(pack.objects));
      }),
      fuzzParameters(300),
    );
  });

  it("refuses a damaged pack or reads objects that are what their IDs say, and nothing else", async () => {
    await fc.assert(
      fc.asyncProperty(planArb, damageArb, async (plan, damages) => {
        const pack = buildPack(plan);
        try {
          for (const object of await parsePackfile(seal(damage(pack.body, damages)), readExternal(pack))) {
            expect(hashGitObject(object.type, object.content)).toBe(object.oid);
          }
        } catch (err) {
          expect(err).toBeInstanceOf(GitProtocolError);
        }
      }),
      fuzzParameters(1_000),
    );
  });

  it("refuses anything between the last object and the checksum", async () => {
    await fc.assert(
      fc.asyncProperty(planArb, fc.uint8Array({ minLength: 1, maxLength: 30 }), async (plan, junk) => {
        const pack = buildPack(plan);
        await expect(parsePackfile(seal(concatBytes([pack.body, junk])), readExternal(pack))).rejects.toThrow(/junk/);
      }),
      fuzzParameters(50),
    );
  });

  it("applies deltas of random bytes within bounds or not at all", () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 100 }), fc.nat(100), fc.uint8Array({ maxLength: 60 }), (base, size, instructions) => {
        try {
          expect(applyGitDelta(base, Uint8Array.from([base.byteLength, size, ...instructions])).byteLength).toBe(size);
        } catch (err) {
          expect(err).toBeInstanceOf(GitProtocolError);
        }
      }),
      fuzzParameters(5_000),
    );
  });

  it("resolves a long delta chain written backwards without starting over for each link", async () => {
    const links = 20_000;
    const contents: Uint8Array[] = [new Uint8Array(4)];
    const entries: Uint8Array[] = [];
    for (let i = 1; i <= links; i++) {
      const base = contents[i - 1]!;
      const { delta, target } = encodeDelta(base, [{ insert: Uint8Array.from([i >>> 8, i & 0xff]) }, { from: 0, length: 2 }]);
      contents.push(target);
      entries.push(concatBytes([Uint8Array.from([...entryHeader(REF_DELTA, delta.byteLength), ...Buffer.from(hashGitObject("blob", base), "hex")]), new Uint8Array(deflateSync(delta))]));
    }
    const first = concatBytes([Uint8Array.from(entryHeader(TYPE_CODES.blob, 4)), new Uint8Array(deflateSync(contents[0]!))]);
    const body = concatBytes([new Uint8Array(12), ...entries.reverse(), first]);
    body.set(Buffer.from("PACK"));
    new DataView(body.buffer).setUint32(4, 2);
    new DataView(body.buffer).setUint32(8, links + 1);
    let lookups = 0;
    const objects = await parsePackfile(seal(body), { resolveExternalBase: () => (lookups++, null) });
    expect(objects).toHaveLength(new Set(contents.map((content) => hashGitObject("blob", content))).size);
    expect(lookups).toBe(0);
  });
});

describe("fuzzing pkt-lines", () => {
  it("reads back what it writes", () => {
    const lineArb = fc.oneof(fc.constant("flush" as const), fc.constant("delim" as const), fc.uint8Array({ maxLength: 300 }));
    fc.assert(
      fc.property(fc.array(lineArb), (written) => {
        const bytes = concatBytes(written.map((l) => (l === "flush" ? FLUSH_PKT : l === "delim" ? DELIM_PKT : encodePktLine(l))));
        const { lines, remainder } = decodePktLines(bytes);
        expect(remainder).toHaveLength(0);
        expect(lines.map((line) => (line.kind === "data" ? line.bytes : line.kind))).toEqual(written);
      }),
      fuzzParameters(300),
    );
  });

  it("splits any payload over sideband lines and loses none of it", () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 5_000 }), fc.integer({ min: 1, max: 999 }), (payload, size) => {
        const { lines } = decodePktLines(encodeSideband(1, payload, size));
        expect(concatBytes(lines.map((line) => (line.kind === "data" ? line.bytes.subarray(1) : new Uint8Array()))) ).toEqual(payload);
      }),
      fuzzParameters(200),
    );
  });

  it("refuses malformed input as the client's mistake", () => {
    const bytesArb = fc.oneof(fc.uint8Array(), fc.string({ unit: fc.constantFrom(..."0123456789abcdefg\n") }).map((s) => new TextEncoder().encode(s)));
    fc.assert(
      fc.property(bytesArb, (bytes) => {
        try {
          decodePktLines(bytes);
        } catch (err) {
          expect(err).toBeInstanceOf(GitProtocolError);
        }
      }),
      fuzzParameters(3_000),
    );
  });
});
