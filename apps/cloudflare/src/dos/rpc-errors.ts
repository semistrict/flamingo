import { AsyncLocalStorage } from "node:async_hooks";
import { FlamingoError } from "@flamingo/protocol";

const SKIP_METHODS = new Set([
  "constructor",
  "fetch",
  "alarm",
  "webSocketMessage",
  "webSocketClose",
  "webSocketError",
]);

/** Set while a wrapped method runs, so the methods it calls in turn know they are not the RPC entry. */
const insideCall = new AsyncLocalStorage<true>();

/**
 * Called with the error an RPC call into the object failed with: once per call, at the method
 * the caller invoked (not the helpers it went through), after any transaction it ran rolled back.
 */
export type RpcErrorHook<T> = (object: T, method: string, args: readonly unknown[], err: unknown) => void;

/**
 * Wrap Durable Object RPC methods so any thrown `FlamingoError` is re-thrown with its
 * canonical JSON envelope in `Error.message`, ensuring `code`, `status`, `details`, `hint`,
 * and `retryable` survive Cloudflare Workers RPC serialization intact.
 */
export function preserveFlamingoErrors<T extends { prototype: object }>(
  DoClass: T,
  onError?: RpcErrorHook<T["prototype"]>,
): T {
  const proto = DoClass.prototype as Record<string, unknown>;
  for (const key of Object.getOwnPropertyNames(proto)) {
    if (SKIP_METHODS.has(key)) continue;
    const desc = Object.getOwnPropertyDescriptor(proto, key);
    if (!desc || typeof desc.value !== "function") continue;
    const orig = desc.value as (...args: unknown[]) => unknown;
    Object.defineProperty(proto, key, {
      ...desc,
      value(this: T["prototype"], ...args: unknown[]) {
        const entry = insideCall.getStore() === undefined;
        const rethrow = (err: unknown): never => {
          if (entry) onError?.(this, key, args, err);
          if (err instanceof FlamingoError) {
            throw new Error(JSON.stringify(err.toEnvelope()));
          }
          throw err;
        };
        const call = () => {
          try {
            const result = orig.apply(this, args);
            if (result && typeof (result as PromiseLike<unknown>).then === "function") {
              return (result as Promise<unknown>).catch(rethrow);
            }
            return result;
          } catch (err) {
            return rethrow(err);
          }
        };
        return entry ? insideCall.run(true, call) : call();
      },
    });
  }
  return DoClass;
}
