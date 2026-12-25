import { createHash } from "node:crypto";
import { deflateSync, inflateSync } from "node:zlib";
import { applyGitDelta, readVarintSize } from "./delta.ts";
import { GitProtocolError } from "./errors.ts";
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

interface RawPackEntry {
  entryOffset: number;
  typeCode: number;
  baseOffset?: number;
  baseOid?: string;
  data: Uint8Array;
}

type PackLimits = Required<Pick<ParsePackfileOptions, "maxObjects" | "maxTotalBytes" | "maxBlobBytes">>;

/**
 * Parse and verify a Git packfile v2, resolving all `OFS_DELTA` and `REF_DELTA` entries
 * (including chained deltas and thin-pack external bases).
 */
export async function parsePackfile(
  packBytes: Uint8Array,
  options: ParsePackfileOptions = {},
): Promise<GitObject[]> {
  const limits: PackLimits = {
    maxObjects: options.maxObjects ?? 50_000,
    maxTotalBytes: options.maxTotalBytes ?? 128 * 1024 * 1024,
    maxBlobBytes: options.maxBlobBytes ?? MAX_GIT_BLOB_BYTES,
  };
  const { entries, inflatedBytes } = readPackEntries(packBytes, limits);
  return resolvePackEntries(entries, inflatedBytes, limits, options.resolveExternalBase);
}

/** Verify a pack's framing and checksum, and inflate its entries, deltas still unapplied. */
function readPackEntries(
  packBytes: Uint8Array,
  { maxObjects, maxTotalBytes, maxBlobBytes }: PackLimits,
): { entries: RawPackEntry[]; inflatedBytes: number } {
  if (packBytes.byteLength < 32) {
    throw new GitProtocolError("Invalid Git packfile: shorter than minimum 32-byte header + trailer.");
  }
  if (
    packBytes[0] !== 0x50 || // P
    packBytes[1] !== 0x41 || // A
    packBytes[2] !== 0x43 || // C
    packBytes[3] !== 0x4b    // K
  ) {
    throw new GitProtocolError("Invalid Git packfile: missing 'PACK' signature.");
  }

  const view = new DataView(packBytes.buffer, packBytes.byteOffset, packBytes.byteLength);
  const version = view.getUint32(4, false);
  if (version !== 2) {
    throw new GitProtocolError(`Unsupported Git packfile version ${version}; expected 2.`);
  }
  const objectCount = view.getUint32(8, false);
  if (objectCount > maxObjects) {
    throw new GitProtocolError(`Git packfile contains ${objectCount} objects, exceeding limit of ${maxObjects}.`);
  }

  // Verify trailing 20-byte SHA-1 pack checksum.
  const payloadEnd = packBytes.byteLength - 20;
  const expectedChecksum = bytesToHex(packBytes.subarray(payloadEnd));
  const actualChecksum = createHash("sha1").update(packBytes.subarray(0, payloadEnd)).digest("hex");
  if (expectedChecksum !== actualChecksum) {
    throw new GitProtocolError("Corrupted Git packfile: SHA-1 trailer checksum mismatch.");
  }

  let offset = 12;
  let totalInflatedBytes = 0;
  const rawEntries: RawPackEntry[] = [];

  for (let i = 0; i < objectCount; i++) {
    if (offset >= payloadEnd) {
      throw new GitProtocolError(`Truncated Git packfile at object ${i}/${objectCount}.`);
    }
    const entryOffset = offset;
    let byte = packBytes[offset++]!;
    const typeCode = (byte >> 4) & 0x07;
    let expectedSize = byte & 0x0f;
    let mult = 16;
    while ((byte & 0x80) !== 0) {
      if (offset >= payloadEnd) throw new GitProtocolError("Truncated Git packfile object size header.");
      if (mult > 2 ** 46) throw new GitProtocolError("Git packfile object size header overflow.");
      byte = packBytes[offset++]!;
      expectedSize += (byte & 0x7f) * mult;
      if (expectedSize > Number.MAX_SAFE_INTEGER) {
        throw new GitProtocolError("Git packfile object size header overflow.");
      }
      mult *= 128;
    }

    let baseOffset: number | undefined;
    let baseOid: string | undefined;

    if (typeCode === OBJ_OFS_DELTA) {
      if (offset >= payloadEnd) throw new GitProtocolError("Truncated OFS_DELTA offset.");
      let c = packBytes[offset++]!;
      let rel = c & 0x7f;
      while ((c & 0x80) !== 0) {
        if (offset >= payloadEnd) throw new GitProtocolError("Truncated OFS_DELTA offset.");
        c = packBytes[offset++]!;
        rel = (rel + 1) * 128 + (c & 0x7f);
        if (rel > entryOffset - 12) {
          throw new GitProtocolError(`Invalid OFS_DELTA negative offset ${rel} at byte ${entryOffset}.`);
        }
      }
      baseOffset = entryOffset - rel;
      if (baseOffset < 12) {
        throw new GitProtocolError(`Invalid OFS_DELTA negative offset ${rel} at byte ${entryOffset}.`);
      }
    } else if (typeCode === OBJ_REF_DELTA) {
      if (offset + 20 > payloadEnd) throw new GitProtocolError("Truncated REF_DELTA base OID.");
      baseOid = bytesToHex(packBytes.subarray(offset, offset + 20));
      offset += 20;
    } else if (!(typeCode in CODE_TO_TYPE)) {
      throw new GitProtocolError(`Invalid Git packfile object type code ${typeCode}.`);
    }

    if (typeCode === OBJ_BLOB && expectedSize > maxBlobBytes) {
      throw new GitProtocolError(gitBlobTooLargeMessage(expectedSize, maxBlobBytes));
    }

    const remainingBytes = maxTotalBytes - totalInflatedBytes;
    if (expectedSize > remainingBytes) {
      throw new GitProtocolError(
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
        throw new GitProtocolError(
          `Git packfile object ${i} inflated size exceeds allowed limit of ${Math.min(expectedSize, remainingBytes)} bytes.`,
        );
      }
      throw new GitProtocolError(
        `Corrupted Git packfile: object ${i} is not a zlib stream (${err instanceof Error ? err.message : String(err)}).`,
        { cause: err },
      );
    }
    const consumed = inflated.engine.bytesWritten;
    if (consumed <= 0) {
      throw new GitProtocolError(`Failed to advance past zlib stream at object ${i}.`);
    }
    offset += consumed;

    const data = new Uint8Array(
      inflated.buffer.buffer,
      inflated.buffer.byteOffset,
      inflated.buffer.byteLength,
    );
    if (data.byteLength !== expectedSize) {
      throw new GitProtocolError(
        `Git packfile object ${i} size mismatch: header declared ${expectedSize}, inflated ${data.byteLength}.`,
      );
    }
    totalInflatedBytes += data.byteLength;
    if (totalInflatedBytes > maxTotalBytes) {
      throw new GitProtocolError(`Git packfile exceeds maximum total inflated size of ${maxTotalBytes} bytes.`);
    }

    rawEntries.push({ entryOffset, typeCode, baseOffset, baseOid, data });
  }

  if (offset !== payloadEnd) {
    throw new GitProtocolError(`Corrupted Git packfile: ${payloadEnd - offset} bytes of junk after its last object.`);
  }
  return { entries: rawEntries, inflatedBytes: totalInflatedBytes };
}

/** Turn entries into objects, applying each delta as soon as its base is known. */
async function resolvePackEntries(
  entries: readonly RawPackEntry[],
  inflatedBytes: number,
  { maxTotalBytes, maxBlobBytes }: PackLimits,
  resolveExternalBase: ParsePackfileOptions["resolveExternalBase"],
): Promise<GitObject[]> {
  const resolved = new Map<string, GitObject>();
  const waitingForOffset = new Map<number, RawPackEntry[]>();
  const waitingForOid = new Map<string, RawPackEntry[]>();
  const ready: Array<{ entry: RawPackEntry; object: GitObject }> = [];
  let totalBytes = inflatedBytes;

  const finish = (entry: RawPackEntry, type: GitObjectType, content: Uint8Array): void => {
    const object: GitObject = { oid: hashGitObject(type, content), type, content };
    resolved.set(object.oid, object);
    ready.push({ entry, object });
  };

  const applyDelta = (entry: RawPackEntry, base: GitObject): void => {
    const targetBytes = readVarintSize(entry.data, readVarintSize(entry.data, 0).nextOffset).value;
    if (base.type === "blob" && targetBytes > maxBlobBytes) {
      throw new GitProtocolError(gitBlobTooLargeMessage(targetBytes, maxBlobBytes));
    }
    totalBytes += targetBytes;
    if (totalBytes > maxTotalBytes) {
      throw new GitProtocolError(`Git packfile exceeds maximum total size of ${maxTotalBytes} bytes after delta expansion.`);
    }
    finish(entry, base.type, applyGitDelta(base.content, entry.data));
  };

  const applyDeltasOn = <K>(waiting: Map<K, RawPackEntry[]>, key: K, base: GitObject): void => {
    const deltas = waiting.get(key);
    waiting.delete(key);
    for (const delta of deltas ?? []) applyDelta(delta, base);
  };

  const applyReadyBases = (): void => {
    for (let next = ready.pop(); next; next = ready.pop()) {
      applyDeltasOn(waitingForOffset, next.entry.entryOffset, next.object);
      applyDeltasOn(waitingForOid, next.object.oid, next.object);
    }
  };

  for (const entry of entries) {
    const type = CODE_TO_TYPE[entry.typeCode];
    if (type) finish(entry, type, entry.data);
    else if (entry.baseOffset !== undefined) pushTo(waitingForOffset, entry.baseOffset, entry);
    else pushTo(waitingForOid, entry.baseOid!, entry);
  }
  applyReadyBases();

  // What still waits for an object by ID needs one the pack left out as already in the repository.
  for (const oid of [...waitingForOid.keys()]) {
    if (!waitingForOid.has(oid)) continue;
    const base = await resolveExternalBase?.(oid);
    if (!base) continue;
    applyDeltasOn(waitingForOid, oid, base);
    applyReadyBases();
  }

  const [missingOid] = waitingForOid.keys();
  if (missingOid !== undefined) throw new GitProtocolError(`Missing REF_DELTA base object '${missingOid}'.`);
  const [missingOffset] = waitingForOffset.keys();
  if (missingOffset !== undefined) throw new GitProtocolError(`Unresolvable OFS_DELTA base at offset ${missingOffset}.`);
  return [...resolved.values()];
}

function pushTo<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const values = map.get(key);
  if (values) values.push(value);
  else map.set(key, [value]);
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
