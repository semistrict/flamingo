/**
 * Pure-TypeScript, Workers-safe USTAR `.tar.gz` packer & unpacker using standard Web
 * `CompressionStream("gzip")` / `DecompressionStream("gzip")`. Zero native or Node-only deps.
 */

export interface TarEntry {
  path: string;
  bytes: Uint8Array;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

function writeOctal(buf: Uint8Array, offset: number, length: number, value: number): void {
  const octal = Math.max(0, Math.floor(value)).toString(8).padStart(length - 1, "0");
  for (let i = 0; i < length - 1; i++) {
    buf[offset + i] = octal.charCodeAt(i);
  }
  buf[offset + length - 1] = 0;
}

function writeString(buf: Uint8Array, offset: number, length: number, text: string): void {
  const encoded = enc.encode(text);
  const n = Math.min(encoded.length, length);
  buf.set(encoded.subarray(0, n), offset);
}

function readString(buf: Uint8Array, offset: number, length: number): string {
  let end = offset;
  const max = offset + length;
  while (end < max && buf[end] !== 0) end++;
  return dec.decode(buf.subarray(offset, end));
}

function readOctal(buf: Uint8Array, offset: number, length: number): number {
  const raw = readString(buf, offset, length).trim();
  if (!raw) return 0;
  const parsed = parseInt(raw, 8);
  return Number.isFinite(parsed) ? parsed : 0;
}

function normalizeTarPath(raw: string): string {
  const clean = raw
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
  if (!clean || clean === "." || clean.split("/").some((seg) => seg === ".." || seg === "")) {
    throw new Error(`Unsafe tar entry path: '${raw}'`);
  }
  return clean;
}

/** Pack files into an uncompressed USTAR tar buffer. */
export function packTar(entries: readonly TarEntry[]): Uint8Array {
  const sorted = [...entries]
    .map((e) => ({ path: normalizeTarPath(e.path), bytes: e.bytes }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const chunks: Uint8Array[] = [];
  for (const entry of sorted) {
    let name = entry.path;
    let prefix = "";
    if (enc.encode(name).length > 100) {
      const idx = name.lastIndexOf("/");
      if (idx > 0 && enc.encode(name.slice(0, idx)).length <= 155 && enc.encode(name.slice(idx + 1)).length <= 100) {
        prefix = name.slice(0, idx);
        name = name.slice(idx + 1);
      } else {
        throw new Error(`Tar entry path too long (>100 bytes): '${entry.path}'`);
      }
    }
    const header = new Uint8Array(512);
    writeString(header, 0, 100, name);
    writeOctal(header, 100, 8, 0o644);
    writeOctal(header, 108, 8, 0);
    writeOctal(header, 116, 8, 0);
    writeOctal(header, 124, 12, entry.bytes.byteLength);
    writeOctal(header, 136, 12, 0); // deterministic mtime = 0
    // Checksum field filled with spaces during computation
    header.fill(0x20, 148, 156);
    header[156] = 0x30; // '0' regular file
    writeString(header, 257, 6, "ustar");
    header[262] = 0;
    header[263] = 0x30;
    header[264] = 0x30;
    if (prefix) writeString(header, 345, 155, prefix);

    let sum = 0;
    for (let i = 0; i < 512; i++) sum += header[i]!;
    writeOctal(header, 148, 7, sum);
    header[155] = 0x20;

    chunks.push(header);
    if (entry.bytes.byteLength > 0) {
      chunks.push(entry.bytes);
      const rem = entry.bytes.byteLength % 512;
      if (rem !== 0) chunks.push(new Uint8Array(512 - rem));
    }
  }
  // Two 512-byte zero blocks terminate a tar archive.
  chunks.push(new Uint8Array(1024));

  const total = chunks.reduce((acc, c) => acc + c.byteLength, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.byteLength;
  }
  return out;
}

/** Unpack regular files from an uncompressed USTAR/POSIX tar buffer. */
export function unpackTar(
  tarBytes: Uint8Array,
  limits?: { maxFiles?: number; maxTotalBytes?: number },
): TarEntry[] {
  const maxFiles = limits?.maxFiles ?? 256;
  const maxTotalBytes = limits?.maxTotalBytes ?? 20 * 1024 * 1024;
  const entries: TarEntry[] = [];
  let offset = 0;
  let totalOut = 0;
  let paxPath: string | null = null;

  while (offset + 512 <= tarBytes.byteLength) {
    const header = tarBytes.subarray(offset, offset + 512);
    let allZero = true;
    for (let i = 0; i < 512; i++) {
      if (header[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;

    const rawName = readString(header, 0, 100);
    const prefix = readString(header, 345, 155);
    const size = readOctal(header, 124, 12);
    const typeFlag = header[156]!;
    offset += 512;

    if (size < 0 || offset + size > tarBytes.byteLength) {
      throw new Error("Truncated or invalid tar archive.");
    }
    const content = tarBytes.slice(offset, offset + size);
    const padded = Math.ceil(size / 512) * 512;
    offset += padded;

    // PAX extended header ('x') may carry long path
    if (typeFlag === 0x78) {
      const text = dec.decode(content);
      const m = /\d+ path=([^\n]+)\n/.exec(text);
      if (m) paxPath = m[1]!;
      continue;
    }
    // GNU LongLink ('L')
    if (typeFlag === 0x4c) {
      paxPath = dec.decode(content).replace(/\0+$/, "");
      continue;
    }

    const fullRawPath = paxPath ?? (prefix ? `${prefix}/${rawName}` : rawName);
    paxPath = null;

    // Regular file ('0' or '\0')
    if (typeFlag === 0x30 || typeFlag === 0) {
      const path = normalizeTarPath(fullRawPath);
      if (entries.length >= maxFiles) {
        throw new Error(`Tar archive exceeds maximum file count (${maxFiles}).`);
      }
      totalOut += content.byteLength;
      if (totalOut > maxTotalBytes) {
        throw new Error(`Tar archive unpacked size exceeds ${maxTotalBytes} bytes.`);
      }
      entries.push({ path, bytes: content });
    }
  }
  return entries;
}

async function readStreamBytes(stream: ReadableStream<Uint8Array>, maxBytes?: number): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (maxBytes !== undefined && total > maxBytes) {
        throw new Error(`Stream exceeded maximum byte limit (${maxBytes}).`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.byteLength;
  }
  return out;
}

/** Pack files into a gzipped `.tar.gz` archive (Workers-safe Web Streams). */
export async function packTarGz(entries: readonly TarEntry[]): Promise<Uint8Array> {
  const tar = packTar(entries);
  const stream = new Blob([tar as BlobPart]).stream().pipeThrough(new CompressionStream("gzip"));
  return readStreamBytes(stream);
}

/** Unpack a `.tar.gz` (or raw `.tar`) archive into normalized file entries. */
export async function unpackTarGz(
  bytes: Uint8Array,
  limits?: { maxFiles?: number; maxTotalBytes?: number },
): Promise<TarEntry[]> {
  const maxTotalBytes = limits?.maxTotalBytes ?? 20 * 1024 * 1024;
  const isGzip = bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
  const tarBytes = isGzip
    ? await readStreamBytes(
        new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream("gzip")),
        maxTotalBytes + 1024 * 1024,
      )
    : bytes;
  const entries = unpackTar(tarBytes, limits);
  // Strip single common root folder (e.g. `package/` from npm tarballs or `comments/` from release tarballs)
  // if `manifest.json` sits one directory down.
  if (!entries.some((e) => e.path === "manifest.json")) {
    const manifestEntry = entries.find((e) => /^[^/]+\/manifest\.json$/.test(e.path));
    if (manifestEntry) {
      const prefix = `${manifestEntry.path.split("/")[0]!}/`;
      return entries
        .filter((e) => e.path.startsWith(prefix))
        .map((e) => ({ path: e.path.slice(prefix.length), bytes: e.bytes }));
    }
  }
  return entries;
}
