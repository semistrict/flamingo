import { FlamingoError } from "@flamingo/protocol";

const SKIP_METHODS = new Set([
  "constructor",
  "fetch",
  "alarm",
  "webSocketMessage",
  "webSocketClose",
  "webSocketError",
]);

/**
 * Wrap Durable Object RPC methods so any thrown `FlamingoError` is re-thrown with its
 * canonical JSON envelope in `Error.message`, ensuring `code`, `status`, `details`, `hint`,
 * and `retryable` survive Cloudflare Workers RPC serialization intact.
 */
export function preserveFlamingoErrors<T extends { prototype: object }>(DoClass: T): T {
  const proto = DoClass.prototype as Record<string, unknown>;
  for (const key of Object.getOwnPropertyNames(proto)) {
    if (SKIP_METHODS.has(key)) continue;
    const desc = Object.getOwnPropertyDescriptor(proto, key);
    if (!desc || typeof desc.value !== "function") continue;
    const orig = desc.value as (...args: unknown[]) => unknown;
    Object.defineProperty(proto, key, {
      ...desc,
      value(this: unknown, ...args: unknown[]) {
        try {
          const result = orig.apply(this, args);
          if (result && typeof (result as PromiseLike<unknown>).then === "function") {
            return (result as Promise<unknown>).catch((err) => {
              if (err instanceof FlamingoError) {
                throw new Error(JSON.stringify(err.toEnvelope()));
              }
              throw err;
            });
          }
          return result;
        } catch (err) {
          if (err instanceof FlamingoError) {
            throw new Error(JSON.stringify(err.toEnvelope()));
          }
          throw err;
        }
      },
    });
  }
  return DoClass;
}
