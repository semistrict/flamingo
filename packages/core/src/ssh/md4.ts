/** Pure-TypeScript RFC 1320 MD4 implementation (used by rsync protocol 29 file checksums). */

function rotl(x: number, n: number): number {
  return (x << n) | (x >>> (32 - n));
}

function f(x: number, y: number, z: number): number {
  return (x & y) | (~x & z);
}

function g(x: number, y: number, z: number): number {
  return (x & y) | (x & z) | (y & z);
}

function h(x: number, y: number, z: number): number {
  return x ^ y ^ z;
}

/** Compute the 16-byte MD4 digest of one or more byte chunks. */
export function md4(...chunks: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  let totalLen = 0;
  for (const c of chunks) totalLen += c.byteLength;

  // Pad to 56 mod 64 bytes, plus 8-byte little-endian bit length
  const padZeroBytes = (55 - (totalLen % 64) + 64) % 64;
  const paddedLen = totalLen + 1 + padZeroBytes + 8;
  const buf = new Uint8Array(new ArrayBuffer(paddedLen));
  let offset = 0;
  for (const c of chunks) {
    buf.set(c, offset);
    offset += c.byteLength;
  }
  buf[offset] = 0x80;

  const view = new DataView(buf.buffer);
  const bitLen = BigInt(totalLen) * 8n;
  view.setUint32(paddedLen - 8, Number(bitLen & 0xffffffffn), true);
  view.setUint32(paddedLen - 4, Number((bitLen >> 32n) & 0xffffffffn), true);

  let a = 0x67452301;
  let b = 0xefcdab89;
  let c = 0x98badcfe;
  let d = 0x10325476;

  const x = new Uint32Array(16);

  for (let block = 0; block < paddedLen; block += 64) {
    for (let i = 0; i < 16; i++) {
      x[i] = view.getUint32(block + i * 4, true);
    }

    const aa = a;
    const bb = b;
    const cc = c;
    const dd = d;

    // Round 1
    a = rotl((a + f(b, c, d) + x[0]!) | 0, 3);
    d = rotl((d + f(a, b, c) + x[1]!) | 0, 7);
    c = rotl((c + f(d, a, b) + x[2]!) | 0, 11);
    b = rotl((b + f(c, d, a) + x[3]!) | 0, 19);
    a = rotl((a + f(b, c, d) + x[4]!) | 0, 3);
    d = rotl((d + f(a, b, c) + x[5]!) | 0, 7);
    c = rotl((c + f(d, a, b) + x[6]!) | 0, 11);
    b = rotl((b + f(c, d, a) + x[7]!) | 0, 19);
    a = rotl((a + f(b, c, d) + x[8]!) | 0, 3);
    d = rotl((d + f(a, b, c) + x[9]!) | 0, 7);
    c = rotl((c + f(d, a, b) + x[10]!) | 0, 11);
    b = rotl((b + f(c, d, a) + x[11]!) | 0, 19);
    a = rotl((a + f(b, c, d) + x[12]!) | 0, 3);
    d = rotl((d + f(a, b, c) + x[13]!) | 0, 7);
    c = rotl((c + f(d, a, b) + x[14]!) | 0, 11);
    b = rotl((b + f(c, d, a) + x[15]!) | 0, 19);

    // Round 2
    a = rotl((a + g(b, c, d) + x[0]! + 0x5a827999) | 0, 3);
    d = rotl((d + g(a, b, c) + x[4]! + 0x5a827999) | 0, 5);
    c = rotl((c + g(d, a, b) + x[8]! + 0x5a827999) | 0, 9);
    b = rotl((b + g(c, d, a) + x[12]! + 0x5a827999) | 0, 13);
    a = rotl((a + g(b, c, d) + x[1]! + 0x5a827999) | 0, 3);
    d = rotl((d + g(a, b, c) + x[5]! + 0x5a827999) | 0, 5);
    c = rotl((c + g(d, a, b) + x[9]! + 0x5a827999) | 0, 9);
    b = rotl((b + g(c, d, a) + x[13]! + 0x5a827999) | 0, 13);
    a = rotl((a + g(b, c, d) + x[2]! + 0x5a827999) | 0, 3);
    d = rotl((d + g(a, b, c) + x[6]! + 0x5a827999) | 0, 5);
    c = rotl((c + g(d, a, b) + x[10]! + 0x5a827999) | 0, 9);
    b = rotl((b + g(c, d, a) + x[14]! + 0x5a827999) | 0, 13);
    a = rotl((a + g(b, c, d) + x[3]! + 0x5a827999) | 0, 3);
    d = rotl((d + g(a, b, c) + x[7]! + 0x5a827999) | 0, 5);
    c = rotl((c + g(d, a, b) + x[11]! + 0x5a827999) | 0, 9);
    b = rotl((b + g(c, d, a) + x[15]! + 0x5a827999) | 0, 13);

    // Round 3
    a = rotl((a + h(b, c, d) + x[0]! + 0x6ed9eba1) | 0, 3);
    d = rotl((d + h(a, b, c) + x[8]! + 0x6ed9eba1) | 0, 9);
    c = rotl((c + h(d, a, b) + x[4]! + 0x6ed9eba1) | 0, 11);
    b = rotl((b + h(c, d, a) + x[12]! + 0x6ed9eba1) | 0, 15);
    a = rotl((a + h(b, c, d) + x[2]! + 0x6ed9eba1) | 0, 3);
    d = rotl((d + h(a, b, c) + x[10]! + 0x6ed9eba1) | 0, 9);
    c = rotl((c + h(d, a, b) + x[6]! + 0x6ed9eba1) | 0, 11);
    b = rotl((b + h(c, d, a) + x[14]! + 0x6ed9eba1) | 0, 15);
    a = rotl((a + h(b, c, d) + x[1]! + 0x6ed9eba1) | 0, 3);
    d = rotl((d + h(a, b, c) + x[9]! + 0x6ed9eba1) | 0, 9);
    c = rotl((c + h(d, a, b) + x[5]! + 0x6ed9eba1) | 0, 11);
    b = rotl((b + h(c, d, a) + x[13]! + 0x6ed9eba1) | 0, 15);
    a = rotl((a + h(b, c, d) + x[3]! + 0x6ed9eba1) | 0, 3);
    d = rotl((d + h(a, b, c) + x[11]! + 0x6ed9eba1) | 0, 9);
    c = rotl((c + h(d, a, b) + x[7]! + 0x6ed9eba1) | 0, 11);
    b = rotl((b + h(c, d, a) + x[15]! + 0x6ed9eba1) | 0, 15);

    a = (a + aa) | 0;
    b = (b + bb) | 0;
    c = (c + cc) | 0;
    d = (d + dd) | 0;
  }

  const out = new Uint8Array(new ArrayBuffer(16));
  const outView = new DataView(out.buffer);
  outView.setUint32(0, a >>> 0, true);
  outView.setUint32(4, b >>> 0, true);
  outView.setUint32(8, c >>> 0, true);
  outView.setUint32(12, d >>> 0, true);
  return out;
}

/** Rsync protocol 29 file checksum: `MD4(int32_le(checksumSeed) || fileBytes)`. */
export function rsyncMd4(bytes: Uint8Array, checksumSeed: number): Uint8Array<ArrayBuffer> {
  const seedBuf = new Uint8Array(new ArrayBuffer(4));
  new DataView(seedBuf.buffer).setInt32(0, checksumSeed | 0, true);
  return md4(seedBuf, bytes);
}
