/** Binary encoding/decoding helpers for SSH2 wire types (RFC 4251 §5) and async stream reading. */

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function concatBytes(...chunks: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const out = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

export function writeUint32BE(n: number): Uint8Array<ArrayBuffer> {
  const buf = new Uint8Array(new ArrayBuffer(4));
  new DataView(buf.buffer).setUint32(0, n >>> 0, false);
  return buf;
}

export function readUint32BE(bytes: Uint8Array, offset: number): number {
  return new DataView(bytes.buffer, bytes.byteOffset + offset, 4).getUint32(0, false);
}

export function encodeString(data: string | Uint8Array): Uint8Array<ArrayBuffer> {
  const bytes = typeof data === "string" ? textEncoder.encode(data) : data;
  const out = new Uint8Array(new ArrayBuffer(4 + bytes.byteLength));
  new DataView(out.buffer).setUint32(0, bytes.byteLength, false);
  out.set(bytes, 4);
  return out;
}

/** Encode an unsigned big-endian integer as an SSH `mpint` (RFC 4251 §5). */
export function encodeMpint(unsignedBigEndian: Uint8Array): Uint8Array<ArrayBuffer> {
  let start = 0;
  while (start < unsignedBigEndian.byteLength && unsignedBigEndian[start] === 0) {
    start += 1;
  }
  const trimmed = unsignedBigEndian.subarray(start);
  if (trimmed.byteLength === 0) {
    return writeUint32BE(0);
  }
  const needsZero = (trimmed[0]! & 0x80) !== 0;
  const len = trimmed.byteLength + (needsZero ? 1 : 0);
  const out = new Uint8Array(new ArrayBuffer(4 + len));
  new DataView(out.buffer).setUint32(0, len, false);
  if (needsZero) {
    out[4] = 0;
    out.set(trimmed, 5);
  } else {
    out.set(trimmed, 4);
  }
  return out;
}

export function encodeNameList(names: readonly string[]): Uint8Array<ArrayBuffer> {
  return encodeString(names.join(","));
}

/** Cursor-based reader for SSH2 binary payloads. */
export class SshBufferReader {
  readonly #bytes: Uint8Array;
  #offset = 0;

  constructor(bytes: Uint8Array, offset = 0) {
    this.#bytes = bytes;
    this.#offset = offset;
  }

  get remaining(): number {
    return this.#bytes.byteLength - this.#offset;
  }

  get offset(): number {
    return this.#offset;
  }

  readByte(): number {
    if (this.#offset + 1 > this.#bytes.byteLength) {
      throw new Error("SSH buffer underflow reading byte.");
    }
    return this.#bytes[this.#offset++]!;
  }

  readBoolean(): boolean {
    return this.readByte() !== 0;
  }

  readUint32(): number {
    if (this.#offset + 4 > this.#bytes.byteLength) {
      throw new Error("SSH buffer underflow reading uint32.");
    }
    const val = readUint32BE(this.#bytes, this.#offset);
    this.#offset += 4;
    return val;
  }

  readUint64(): bigint {
    const hi = BigInt(this.readUint32());
    const lo = BigInt(this.readUint32());
    return (hi << 32n) | lo;
  }

  readBytes(length: number): Uint8Array<ArrayBuffer> {
    if (length < 0 || this.#offset + length > this.#bytes.byteLength) {
      throw new Error(`SSH buffer underflow reading ${length} bytes.`);
    }
    const out = new Uint8Array(new ArrayBuffer(length));
    out.set(this.#bytes.subarray(this.#offset, this.#offset + length));
    this.#offset += length;
    return out;
  }

  readStringBytes(): Uint8Array<ArrayBuffer> {
    const len = this.readUint32();
    return this.readBytes(len);
  }

  readString(): string {
    return textDecoder.decode(this.readStringBytes());
  }

  readNameList(): string[] {
    const s = this.readString();
    return s.length === 0 ? [] : s.split(",");
  }
}

/** Growable builder for SSH2 binary payloads. */
export class SshBufferWriter {
  readonly #parts: Uint8Array[] = [];

  writeByte(b: number): this {
    const out = new Uint8Array(new ArrayBuffer(1));
    out[0] = b & 0xff;
    this.#parts.push(out);
    return this;
  }

  writeBoolean(v: boolean): this {
    return this.writeByte(v ? 1 : 0);
  }

  writeUint32(n: number): this {
    this.#parts.push(writeUint32BE(n));
    return this;
  }

  writeUint64(n: bigint): this {
    const buf = new Uint8Array(new ArrayBuffer(8));
    new DataView(buf.buffer).setBigUint64(0, n, false);
    this.#parts.push(buf);
    return this;
  }

  writeRaw(bytes: Uint8Array): this {
    this.#parts.push(bytes);
    return this;
  }

  writeString(data: string | Uint8Array): this {
    this.#parts.push(encodeString(data));
    return this;
  }

  writeNameList(names: readonly string[]): this {
    this.#parts.push(encodeNameList(names));
    return this;
  }

  writeMpint(unsignedBigEndian: Uint8Array): this {
    this.#parts.push(encodeMpint(unsignedBigEndian));
    return this;
  }

  toUint8Array(): Uint8Array<ArrayBuffer> {
    return concatBytes(...this.#parts);
  }
}

/**
 * Buffered async reader over any `ReadableStream<Uint8Array>`, supporting exact-length reads
 * and line reads without dropping unread bytes across chunks.
 */
export class AsyncByteReader {
  readonly #reader: ReadableStreamDefaultReader<Uint8Array>;
  #chunks: Uint8Array[] = [];
  #headOffset = 0;
  #buffered = 0;
  #eof = false;

  constructor(stream: ReadableStream<Uint8Array>) {
    this.#reader = stream.getReader();
  }

  async #fill(): Promise<boolean> {
    if (this.#eof) return false;
    const { done, value } = await this.#reader.read();
    if (done || !value) {
      this.#eof = true;
      return false;
    }
    if (value.byteLength > 0) {
      this.#chunks.push(value);
      this.#buffered += value.byteLength;
    }
    return true;
  }

  #consume(count: number): Uint8Array<ArrayBuffer> {
    const out = new Uint8Array(new ArrayBuffer(count));
    let written = 0;
    while (written < count) {
      const head = this.#chunks[0]!;
      const avail = head.byteLength - this.#headOffset;
      const take = Math.min(avail, count - written);
      out.set(head.subarray(this.#headOffset, this.#headOffset + take), written);
      written += take;
      this.#headOffset += take;
      this.#buffered -= take;
      if (this.#headOffset >= head.byteLength) {
        this.#chunks.shift();
        this.#headOffset = 0;
      }
    }
    return out;
  }

  /** Read exactly `count` bytes, or return `null` on clean EOF before any bytes are read. */
  async readExactOrEof(count: number): Promise<Uint8Array<ArrayBuffer> | null> {
    if (count === 0) return new Uint8Array(new ArrayBuffer(0));
    while (this.#buffered < count) {
      const gotMore = await this.#fill();
      if (!gotMore) {
        if (this.#buffered === 0) return null;
        throw new Error(`Unexpected EOF: needed ${count} bytes, got ${this.#buffered}.`);
      }
    }
    return this.#consume(count);
  }

  /** Read exactly `count` bytes, throwing on EOF. */
  async readExact(count: number): Promise<Uint8Array<ArrayBuffer>> {
    const data = await this.readExactOrEof(count);
    if (data === null) {
      throw new Error(`Unexpected EOF: needed ${count} bytes.`);
    }
    return data;
  }

  /** Read a `\n`-terminated line (up to `maxBytes`), returning the line without `\r\n` or `\n`. */
  async readLine(maxBytes = 1024): Promise<string> {
    const out: number[] = [];
    while (true) {
      if (this.#buffered === 0) {
        const gotMore = await this.#fill();
        if (!gotMore) {
          if (out.length === 0) throw new Error("Unexpected EOF while reading line.");
          break;
        }
      }
      const head = this.#chunks[0]!;
      let idx = -1;
      for (let i = this.#headOffset; i < head.byteLength; i++) {
        if (head[i] === 0x0a) {
          idx = i;
          break;
        }
      }
      if (idx !== -1) {
        const len = idx - this.#headOffset;
        if (out.length + len > maxBytes) throw new Error(`Line exceeds ${maxBytes} bytes.`);
        for (let i = this.#headOffset; i < idx; i++) out.push(head[i]!);
        this.#buffered -= len + 1;
        this.#headOffset = idx + 1;
        if (this.#headOffset >= head.byteLength) {
          this.#chunks.shift();
          this.#headOffset = 0;
        }
        break;
      }
      const avail = head.byteLength - this.#headOffset;
      if (out.length + avail > maxBytes) throw new Error(`Line exceeds ${maxBytes} bytes.`);
      for (let i = this.#headOffset; i < head.byteLength; i++) out.push(head[i]!);
      this.#buffered -= avail;
      this.#chunks.shift();
      this.#headOffset = 0;
    }
    if (out.length > 0 && out[out.length - 1] === 0x0d) out.pop();
    return textDecoder.decode(new Uint8Array(out));
  }

  /** Read up to `maxBytes` currently available (or waits for at least 1 byte), returning `null` on EOF. */
  async readSome(maxBytes = 65536): Promise<Uint8Array<ArrayBuffer> | null> {
    while (this.#buffered === 0) {
      const gotMore = await this.#fill();
      if (!gotMore) return null;
    }
    return this.#consume(Math.min(this.#buffered, maxBytes));
  }

  async cancel(): Promise<void> {
    try {
      await this.#reader.cancel();
    } catch {
      // Ignore cancel errors on already-closed streams.
    } finally {
      try {
        this.#reader.releaseLock();
      } catch {
        // ignore
      }
    }
  }
}
