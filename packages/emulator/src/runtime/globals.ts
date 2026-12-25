/**
 * Installs minimal Cloudflare Workers global primitives (`URLPattern`, `WebSocketPair`,
 * `WebSocketRequestResponsePair`, `FixedLengthStream`, `crypto.DigestStream`) on `globalThis` when running
 * Flamingo's Worker & Durable Object code directly in Node.js (including Node 22, where
 * `URLPattern` is not yet a built-in global).
 */
import { createHash } from "node:crypto";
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

/** `new crypto.DigestStream("SHA-256")`: `digest` resolves with the hash of what was written, once it is closed. */
class LocalDigestStream extends WritableStream<Uint8Array> {
  readonly digest: Promise<ArrayBuffer>;

  constructor(algorithm: string) {
    const hash = createHash(algorithm.replace("-", ""));
    const { promise, resolve, reject } = Promise.withResolvers<ArrayBuffer>();
    super({
      write: (chunk) => void hash.update(chunk),
      close: () => resolve(new Uint8Array(hash.digest()).buffer),
      abort: reject,
    });
    this.digest = promise;
  }
}

interface CompiledPattern {
  regex: RegExp;
  names: string[];
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function compilePathnamePattern(pattern: string): CompiledPattern {
  const names: string[] = [];
  let regexSource = "^";
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === ":") {
      let j = i + 1;
      while (j < pattern.length && /[A-Za-z0-9_]/.test(pattern[j]!)) j++;
      const name = pattern.slice(i + 1, j);
      if (name.length > 0) {
        names.push(name);
        if (pattern[j] === "*") {
          regexSource += "(.*)";
          j++;
        } else if (pattern[j] === "+") {
          regexSource += "(.+)";
          j++;
        } else {
          regexSource += "([^/]+)";
        }
        i = j;
        continue;
      }
    }
    if (ch === "*") {
      names.push(String(names.length));
      regexSource += "(.*)";
      i++;
      continue;
    }
    regexSource += escapeRegExp(ch);
    i++;
  }
  regexSource += "$";
  return { regex: new RegExp(regexSource), names };
}

/** Minimal WHATWG `URLPattern` fallback for Node 22 (`pathname` route matching). */
export class LocalURLPattern {
  readonly #pathnamePattern: CompiledPattern | null;

  constructor(init: string | { pathname?: string } = {}) {
    const pathname = typeof init === "string" ? new URL(init, "http://localhost").pathname : init.pathname;
    this.#pathnamePattern = pathname !== undefined ? compilePathnamePattern(pathname) : null;
  }

  exec(input: string | URL | { pathname?: string }, baseURL?: string): {
    inputs: Array<string | URL | { pathname?: string }>;
    pathname: { input: string; groups: Record<string, string | undefined> };
  } | null {
    let pathname: string;
    if (input instanceof URL) {
      pathname = input.pathname;
    } else if (typeof input === "string") {
      pathname = new URL(input, baseURL ?? "http://localhost").pathname;
    } else {
      pathname = input.pathname ?? "";
    }

    if (!this.#pathnamePattern) {
      return { inputs: [input], pathname: { input: pathname, groups: {} } };
    }
    const match = this.#pathnamePattern.regex.exec(pathname);
    if (!match) return null;
    const groups: Record<string, string | undefined> = {};
    for (let i = 0; i < this.#pathnamePattern.names.length; i++) {
      groups[this.#pathnamePattern.names[i]!] = match[i + 1];
    }
    return {
      inputs: [input],
      pathname: { input: pathname, groups },
    };
  }

  test(input: string | URL | { pathname?: string }, baseURL?: string): boolean {
    return this.exec(input, baseURL) !== null;
  }
}

let installed = false;

export function installEmulatorGlobals(): void {
  if (installed) return;
  installed = true;
  const g = globalThis as Record<string, unknown>;
  if (typeof g.URLPattern === "undefined") {
    g.URLPattern = LocalURLPattern;
  }
  if (typeof g.WebSocketPair === "undefined") {
    g.WebSocketPair = LocalWebSocketPair;
  }
  if (typeof g.WebSocketRequestResponsePair === "undefined") {
    g.WebSocketRequestResponsePair = LocalWebSocketRequestResponsePair;
  }
  if (typeof g.FixedLengthStream === "undefined") {
    g.FixedLengthStream = LocalFixedLengthStream;
  }
  if (!("DigestStream" in crypto)) {
    Object.assign(crypto, { DigestStream: LocalDigestStream });
  }
}

// Install eagerly when imported so top-level Worker initializers (e.g. `new URLPattern(...)`)
// succeed on Node 22 before `generated/worker-runtime.mjs` is evaluated.
installEmulatorGlobals();
