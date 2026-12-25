import { GitProtocolError } from "./errors.ts";

/** Git's binary deltas: an object as copies from a base object and literal insertions. */

export function readVarintSize(buf: Uint8Array, start: number): { value: number; nextOffset: number } {
  let offset = start;
  let value = 0;
  let mult = 1;
  while (offset < buf.byteLength) {
    const byte = buf[offset++]!;
    value += (byte & 0x7f) * mult;
    if (value > Number.MAX_SAFE_INTEGER) {
      throw new GitProtocolError("Git delta varint overflow.");
    }
    if ((byte & 0x80) === 0) {
      return { value, nextOffset: offset };
    }
    mult *= 128;
    if (mult > 2 ** 42) {
      throw new GitProtocolError("Git delta varint overflow.");
    }
  }
  throw new GitProtocolError("Truncated Git delta varint.");
}

/** Apply a Git binary delta stream onto `base` bytes and return the reconstructed target bytes. */
export function applyGitDelta(
  base: Uint8Array,
  delta: Uint8Array,
  options?: { maxOutputBytes?: number },
): Uint8Array {
  const src = readVarintSize(delta, 0);
  if (src.value !== base.byteLength) {
    throw new GitProtocolError(`Git delta base size mismatch: expected ${src.value}, got ${base.byteLength}.`);
  }
  const dst = readVarintSize(delta, src.nextOffset);
  if (options?.maxOutputBytes !== undefined && dst.value > options.maxOutputBytes) {
    throw new GitProtocolError(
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
      // Bits 0-3 say which offset bytes follow, bits 4-6 which size bytes; the others are zero.
      for (let bit = 0; bit < 7; bit++) {
        if ((cmd & (1 << bit)) === 0) continue;
        if (pos >= delta.byteLength) throw new GitProtocolError("Truncated Git delta copy instruction.");
        const byte = delta[pos++]!;
        if (bit < 4) cpOff += byte * 2 ** (8 * bit);
        else cpSize += byte * 2 ** (8 * (bit - 4));
      }
      if (cpSize === 0) cpSize = 0x10000;

      if (cpOff + cpSize > base.byteLength || outPos + cpSize > out.byteLength) {
        throw new GitProtocolError("Git delta copy instruction out of bounds.");
      }
      out.set(base.subarray(cpOff, cpOff + cpSize), outPos);
      outPos += cpSize;
    } else if (cmd > 0) {
      // Insert literal bytes from delta
      if (pos + cmd > delta.byteLength || outPos + cmd > out.byteLength) {
        throw new GitProtocolError("Git delta insert instruction out of bounds.");
      }
      out.set(delta.subarray(pos, pos + cmd), outPos);
      pos += cmd;
      outPos += cmd;
    } else {
      throw new GitProtocolError("Reserved Git delta opcode 0x00 encountered.");
    }
  }

  if (outPos !== out.byteLength) {
    throw new GitProtocolError(`Git delta output size mismatch: expected ${out.byteLength}, produced ${outPos}.`);
  }
  return out;
}
