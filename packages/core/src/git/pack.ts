import { createHash } from "node:crypto";
import { deflateSync, inflateSync } from "node:zlib";
import { hashGitObject, type GitObject, type GitObjectType } from "./objects.ts";
import { concatBytes } from "./pkt-line.ts";

/**
 * Pure-TypeScript Git packfile v2 parser & builder backed by native `node:zlib` & `node:crypto`
 * (compatible with Cloudflare Workers `nodejs_compat`, self-hosted `workerd`, and Node.js).
 */

const OBJ_COMMIT = 1;
const OBJ_TREE = 2;
const OBJ_BLOB = 3;
const OBJ_TAG = 4;
const OBJ_OFS_DELTA = 6;
const OBJ_REF_DELTA = 7;

const CODE_TO_TYPE: Record<number, GitObjectType> = {
  [OBJ_COMMIT]: "commit",
  [OBJ_TREE]: "tree",
  [OBJ_BLOB]: "blob",
  [OBJ_TAG]: "tag",
};

const TYPE_TO_CODE: Record<GitObjectType, number> = {
  commit: OBJ_COMMIT,
  tree: OBJ_TREE,
  blob: OBJ_BLOB,
  tag: OBJ_TAG,
};

/** Maximum size of a single Git blob object (2 MiB). Larger media/binaries belong in `$asset` fields. */
export const MAX_GIT_BLOB_BYTES = 2 * 1024 * 1024;

export function formatGitBlobSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KiB`;
  return `${bytes} bytes`;
}

export function gitBlobTooLargeMessage(
  sizeBytes: number,
  maxBlobBytes = MAX_GIT_BLOB_BYTES,
  filePath?: string,
): string {
  const subject = filePath ? `Git file '${filePath}'` : "Git blob";
  return (
    `${subject} is ${formatGitBlobSize(sizeBytes)}, exceeding the ${formatGitBlobSize(maxBlobBytes)} per-file Git limit. ` +
    "Store videos, audio, PDFs, and large binaries as `$asset` fields on records (`npx @semistrict/flamingo assets put`, `assets_write`, or `Asset.fromFile()`) instead of Git: " +
    "expanded `$asset.url` links (`/v1/assets/get/...`) are same-origin (`'self'`) and stream directly in `<video>`, `<audio>`, and `<img>` with HTTP Range support up to 5 GiB."
  );
}

export interface ParsePackfileOptions {
  /** Maximum number of objects allowed in one packfile (default: 50,000). */
  maxObjects?: number;
  /** Maximum total inflated bytes across all objects in one packfile (default: 128 MiB). */
  maxTotalBytes?: number;
  /** Maximum inflated size of any single Git blob object (default: 2 MiB). */
  maxBlobBytes?: number;
  /** Lookup callback for `REF_DELTA` base objects already present in the repository (thin packs). */
  resolveExternalBase?: (oid: string) => Promise<GitObject | null> | GitObject | null;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

export function readVarintSize(buf: Uint8Array, start: number): { value: number; nextOffset: number } {
  let offset = start;
  let value = 0;
  let mult = 1;
  while (offset < buf.byteLength) {
    const byte = buf[offset++]!;
    value += (byte & 0x7f) * mult;
    if (value > Number.MAX_SAFE_INTEGER) {
      throw new Error("Git delta varint overflow.");
    }
    if ((byte & 0x80) === 0) {
      return { value, nextOffset: offset };
    }
    mult *= 128;
    if (mult > 2 ** 42) {
      throw new Error("Git delta varint overflow.");
    }
  }
  throw new Error("Truncated Git delta varint.");
}

/** Apply a Git binary delta stream onto `base` bytes and return the reconstructed target bytes. */
export function applyGitDelta(
  base: Uint8Array,
  delta: Uint8Array,
  options?: { maxOutputBytes?: number },
): Uint8Array {
  const src = readVarintSize(delta, 0);
  if (src.value !== base.byteLength) {
    throw new Error(`Git delta base size mismatch: expected ${src.value}, got ${base.byteLength}.`);
  }
  const dst = readVarintSize(delta, src.nextOffset);
  if (options?.maxOutputBytes !== undefined && dst.value > options.maxOutputBytes) {
    throw new Error(
      `Git delta target size ${dst.value} exceeds maximum allowed size of ${options.maxOutputBytes} bytes.`,
    );
  }
  const out = new Uint8Array(dst.value);

  let pos = dst.nextOffset;
  let outPos = 0;

  while (pos < delta.byteLength) {
    const cmd = delta[pos++]!;
    if ((cmd & 0x80) !== 0) {
      // Copy from base
      let cpOff = 0;
      let cpSize = 0;
      if (cmd & 0x01) {
        if (pos >= delta.byteLength) throw new Error("Truncated Git delta copy instruction.");
        cpOff += delta[pos++]!;
      }
      if (cmd & 0x02) {
        if (pos >= delta.byteLength) throw new Error("Truncated Git delta copy instruction.");
        cpOff += delta[pos++]! * 0x100;
      }
      if (cmd & 0x04) {
        if (pos >= delta.byteLength) throw new Error("Truncated Git delta copy instruction.");
        cpOff += delta[pos++]! * 0x10000;
      }
      if (cmd & 0x08) {
        if (pos >= delta.byteLength) throw new Error("Truncated Git delta copy instruction.");
        cpOff += delta[pos++]! * 0x1000000;
      }
      if (cmd & 0x10) {
        if (pos >= delta.byteLength) throw new Error("Truncated Git delta copy instruction.");
        cpSize += delta[pos++]!;
      }
      if (cmd & 0x20) {
        if (pos >= delta.byteLength) throw new Error("Truncated Git delta copy instruction.");
        cpSize += delta[pos++]! * 0x100;
      }
      if (cmd & 0x40) {
        if (pos >= delta.byteLength) throw new Error("Truncated Git delta copy instruction.");
        cpSize += delta[pos++]! * 0x10000;
      }
      if (cpSize === 0) cpSize = 0x10000;

      if (cpOff < 0 || cpOff + cpSize > base.byteLength || outPos + cpSize > out.byteLength) {
        throw new Error("Git delta copy instruction out of bounds.");
      }
      out.set(base.subarray(cpOff, cpOff + cpSize), outPos);
      outPos += cpSize;
    } else if (cmd > 0) {
      // Insert literal bytes from delta
      if (pos + cmd > delta.byteLength || outPos + cmd > out.byteLength) {
        throw new Error("Git delta insert instruction out of bounds.");
      }
      out.set(delta.subarray(pos, pos + cmd), outPos);
      pos += cmd;
      outPos += cmd;
    } else {
      throw new Error("Reserved Git delta opcode 0x00 encountered.");
    }
  }

  if (outPos !== out.byteLength) {
    throw new Error(`Git delta output size mismatch: expected ${out.byteLength}, produced ${outPos}.`);
  }
  return out;
}

interface RawPackEntry {
  entryOffset: number;
  typeCode: number;
  baseOffset?: number;
  baseOid?: string;
  data: Uint8Array;
}

/**
 * Parse and verify a Git packfile v2, resolving all `OFS_DELTA` and `REF_DELTA` entries
 * (including chained deltas and thin-pack external bases).
 */
export async function parsePackfile(
  packBytes: Uint8Array,
  options: ParsePackfileOptions = {},
): Promise<GitObject[]> {
  const maxObjects = options.maxObjects ?? 50_000;
  const maxTotalBytes = options.maxTotalBytes ?? 128 * 1024 * 1024;
  const maxBlobBytes = options.maxBlobBytes ?? MAX_GIT_BLOB_BYTES;

  if (packBytes.byteLength < 32) {
    throw new Error("Invalid Git packfile: shorter than minimum 32-byte header + trailer.");
  }
  if (
    packBytes[0] !== 0x50 || // P
    packBytes[1] !== 0x41 || // A
    packBytes[2] !== 0x43 || // C
    packBytes[3] !== 0x4b    // K
  ) {
    throw new Error("Invalid Git packfile: missing 'PACK' signature.");
  }

  const view = new DataView(packBytes.buffer, packBytes.byteOffset, packBytes.byteLength);
  const version = view.getUint32(4, false);
  if (version !== 2) {
    throw new Error(`Unsupported Git packfile version ${version}; expected 2.`);
  }
  const objectCount = view.getUint32(8, false);
  if (objectCount > maxObjects) {
    throw new Error(`Git packfile contains ${objectCount} objects, exceeding limit of ${maxObjects}.`);
  }

  // Verify trailing 20-byte SHA-1 pack checksum.
  const payloadEnd = packBytes.byteLength - 20;
  const expectedChecksum = bytesToHex(packBytes.subarray(payloadEnd));
  const actualChecksum = createHash("sha1").update(packBytes.subarray(0, payloadEnd)).digest("hex");
  if (expectedChecksum !== actualChecksum) {
    throw new Error("Corrupted Git packfile: SHA-1 trailer checksum mismatch.");
  }

  let offset = 12;
  let totalInflatedBytes = 0;
  const rawEntries: RawPackEntry[] = [];

  for (let i = 0; i < objectCount; i++) {
    if (offset >= payloadEnd) {
      throw new Error(`Truncated Git packfile at object ${i}/${objectCount}.`);
    }
    const entryOffset = offset;
    let byte = packBytes[offset++]!;
    const typeCode = (byte >> 4) & 0x07;
    let expectedSize = byte & 0x0f;
    let mult = 16;
    while ((byte & 0x80) !== 0) {
      if (offset >= payloadEnd) throw new Error("Truncated Git packfile object size header.");
      if (mult > 2 ** 46) throw new Error("Git packfile object size header overflow.");
      byte = packBytes[offset++]!;
      expectedSize += (byte & 0x7f) * mult;
      if (expectedSize > Number.MAX_SAFE_INTEGER) {
        throw new Error("Git packfile object size header overflow.");
      }
      mult *= 128;
    }

    let baseOffset: number | undefined;
    let baseOid: string | undefined;

    if (typeCode === OBJ_OFS_DELTA) {
      if (offset >= payloadEnd) throw new Error("Truncated OFS_DELTA offset.");
      let c = packBytes[offset++]!;
      let rel = c & 0x7f;
      while ((c & 0x80) !== 0) {
        if (offset >= payloadEnd) throw new Error("Truncated OFS_DELTA offset.");
        c = packBytes[offset++]!;
        rel = (rel + 1) * 128 + (c & 0x7f);
        if (rel > entryOffset - 12) {
          throw new Error(`Invalid OFS_DELTA negative offset ${rel} at byte ${entryOffset}.`);
        }
      }
      baseOffset = entryOffset - rel;
      if (baseOffset < 12) {
        throw new Error(`Invalid OFS_DELTA negative offset ${rel} at byte ${entryOffset}.`);
      }
    } else if (typeCode === OBJ_REF_DELTA) {
      if (offset + 20 > payloadEnd) throw new Error("Truncated REF_DELTA base OID.");
      baseOid = bytesToHex(packBytes.subarray(offset, offset + 20));
      offset += 20;
    } else if (!(typeCode in CODE_TO_TYPE)) {
      throw new Error(`Invalid Git packfile object type code ${typeCode}.`);
    }

    if (typeCode === OBJ_BLOB && expectedSize > maxBlobBytes) {
      throw new Error(gitBlobTooLargeMessage(expectedSize, maxBlobBytes));
    }

    const remainingBytes = maxTotalBytes - totalInflatedBytes;
    if (expectedSize > remainingBytes) {
      throw new Error(
        `Git packfile object ${i} declared size ${expectedSize} exceeds remaining limit of ${remainingBytes} bytes (max ${maxTotalBytes}).`,
      );
    }

    const maxOutputLength = Math.max(1, Math.min(expectedSize, remainingBytes));
    let inflated: { buffer: Buffer; engine: { bytesWritten: number } };
    try {
      inflated = inflateSync(packBytes.subarray(offset, payloadEnd), {
        info: true,
        maxOutputLength,
      }) as unknown as {
        buffer: Buffer;
        engine: { bytesWritten: number };
      };
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code;
      if (code === "ERR_BUFFER_TOO_LARGE" || err instanceof RangeError) {
        throw new Error(
          `Git packfile object ${i} inflated size exceeds allowed limit of ${Math.min(expectedSize, remainingBytes)} bytes.`,
        );
      }
      throw err;
    }
    const consumed = inflated.engine.bytesWritten;
    if (consumed <= 0) {
      throw new Error(`Failed to advance past zlib stream at object ${i}.`);
    }
    offset += consumed;

    const data = new Uint8Array(
      inflated.buffer.buffer,
      inflated.buffer.byteOffset,
      inflated.buffer.byteLength,
    );
    if (data.byteLength !== expectedSize) {
      throw new Error(
        `Git packfile object ${i} size mismatch: header declared ${expectedSize}, inflated ${data.byteLength}.`,
      );
    }
    totalInflatedBytes += data.byteLength;
    if (totalInflatedBytes > maxTotalBytes) {
      throw new Error(`Git packfile exceeds maximum total inflated size of ${maxTotalBytes} bytes.`);
    }

    rawEntries.push({ entryOffset, typeCode, baseOffset, baseOid, data });
  }

  // Resolve base objects first, then iteratively resolve OFS_DELTA and REF_DELTA chains.
  const resolvedByOffset = new Map<number, GitObject>();
  const resolvedByOid = new Map<string, GitObject>();
  const pendingDeltas: RawPackEntry[] = [];

  for (const entry of rawEntries) {
    const type = CODE_TO_TYPE[entry.typeCode];
    if (type) {
      const oid = hashGitObject(type, entry.data);
      const obj: GitObject = { oid, type, content: entry.data };
      resolvedByOffset.set(entry.entryOffset, obj);
      resolvedByOid.set(oid, obj);
    } else {
      pendingDeltas.push(entry);
    }
  }

  let remaining = pendingDeltas;
  while (remaining.length > 0) {
    const nextRemaining: RawPackEntry[] = [];
    let progressed = false;

    for (const entry of remaining) {
      let base: GitObject | null | undefined;
      if (entry.typeCode === OBJ_OFS_DELTA && entry.baseOffset !== undefined) {
        base = resolvedByOffset.get(entry.baseOffset);
      } else if (entry.typeCode === OBJ_REF_DELTA && entry.baseOid !== undefined) {
        base = resolvedByOid.get(entry.baseOid);
        if (!base && options.resolveExternalBase) {
          base = await options.resolveExternalBase(entry.baseOid);
        }
      }

      if (!base) {
        nextRemaining.push(entry);
        continue;
      }

      const remainingBytes = Math.max(0, maxTotalBytes - totalInflatedBytes);
      const deltaMaxBytes = base.type === "blob" ? Math.min(remainingBytes, maxBlobBytes) : remainingBytes;
      let content: Uint8Array;
      try {
        content = applyGitDelta(base.content, entry.data, { maxOutputBytes: deltaMaxBytes });
      } catch (err) {
        if (base.type === "blob" && err instanceof Error && err.message.includes("exceeds limit")) {
          const declaredTarget = readVarintSize(entry.data, readVarintSize(entry.data, 0).nextOffset).value;
          if (declaredTarget > maxBlobBytes) {
            throw new Error(gitBlobTooLargeMessage(declaredTarget, maxBlobBytes));
          }
        }
        throw err;
      }
      if (base.type === "blob" && content.byteLength > maxBlobBytes) {
        throw new Error(gitBlobTooLargeMessage(content.byteLength, maxBlobBytes));
      }
      totalInflatedBytes += content.byteLength;
      if (totalInflatedBytes > maxTotalBytes) {
        throw new Error(`Git packfile exceeds maximum total size of ${maxTotalBytes} bytes after delta expansion.`);
      }
      const oid = hashGitObject(base.type, content);
      const obj: GitObject = { oid, type: base.type, content };
      resolvedByOffset.set(entry.entryOffset, obj);
      resolvedByOid.set(oid, obj);
      progressed = true;
    }

    if (!progressed) {
      const first = nextRemaining[0]!;
      throw new Error(
        first.baseOid
          ? `Missing REF_DELTA base object '${first.baseOid}'.`
          : `Unresolvable OFS_DELTA base at offset ${first.baseOffset}.`,
      );
    }
    remaining = nextRemaining;
  }

  return [...resolvedByOid.values()];
}

function encodePackObjectHeader(typeCode: number, size: number): Uint8Array {
  const bytes: number[] = [];
  let remaining = size;
  let first = (typeCode << 4) | (remaining & 0x0f);
  remaining = Math.floor(remaining / 16);
  if (remaining > 0) first |= 0x80;
  bytes.push(first);
  while (remaining > 0) {
    let next = remaining & 0x7f;
    remaining = Math.floor(remaining / 128);
    if (remaining > 0) next |= 0x80;
    bytes.push(next);
  }
  return new Uint8Array(bytes);
}

/** Build a valid Git packfile v2 containing `objects` with a trailing SHA-1 checksum. */
export function buildPackfile(objects: readonly GitObject[]): Uint8Array {
  const header = new Uint8Array(12);
  header[0] = 0x50; // P
  header[1] = 0x41; // A
  header[2] = 0x43; // C
  header[3] = 0x4b; // K
  const view = new DataView(header.buffer);
  view.setUint32(4, 2, false); // version 2
  view.setUint32(8, objects.length, false);

  const chunks: Uint8Array[] = [header];
  for (const obj of objects) {
    const typeCode = TYPE_TO_CODE[obj.type];
    chunks.push(encodePackObjectHeader(typeCode, obj.content.byteLength));
    const compressed = deflateSync(obj.content);
    chunks.push(new Uint8Array(compressed.buffer, compressed.byteOffset, compressed.byteLength));
  }

  const body = concatBytes(chunks);
  const checksum = createHash("sha1").update(body).digest();
  return concatBytes([body, new Uint8Array(checksum.buffer, checksum.byteOffset, checksum.byteLength)]);
}
