/**
 * Installs minimal Cloudflare Workers global primitives (`WebSocketPair`,
 * `WebSocketRequestResponsePair`, `FixedLengthStream`) on `globalThis` when running
 * Flamingo's Worker & Durable Object code directly in Node.js.
 */
import { LocalWebSocketPair, LocalWebSocketRequestResponsePair } from "./websockets.ts";

class LocalFixedLengthStream extends TransformStream<Uint8Array, Uint8Array> {
  constructor(expectedLength: number) {
    if (!Number.isInteger(expectedLength) || expectedLength < 0) {
      throw new RangeError(`FixedLengthStream expected a non-negative integer length, got ${expectedLength}`);
    }
    let written = 0;
    super({
      transform(chunk, controller) {
        written += chunk.byteLength;
        if (written > expectedLength) {
          controller.error(
            new TypeError(`FixedLengthStream received ${written} bytes, exceeding expected ${expectedLength} bytes.`),
          );
          return;
        }
        controller.enqueue(chunk);
      },
      flush(controller) {
        if (written < expectedLength) {
          controller.error(
            new TypeError(`FixedLengthStream ended after ${written} bytes; expected ${expectedLength} bytes.`),
          );
        }
      },
    });
  }
}

let installed = false;

export function installEmulatorGlobals(): void {
  if (installed) return;
  installed = true;
  const g = globalThis as Record<string, unknown>;
  if (typeof g.WebSocketPair === "undefined") {
    g.WebSocketPair = LocalWebSocketPair;
  }
  if (typeof g.WebSocketRequestResponsePair === "undefined") {
    g.WebSocketRequestResponsePair = LocalWebSocketRequestResponsePair;
  }
  if (typeof g.FixedLengthStream === "undefined") {
    g.FixedLengthStream = LocalFixedLengthStream;
  }
}
