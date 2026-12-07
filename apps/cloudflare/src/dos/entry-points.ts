import { AsyncLocalStorage } from "node:async_hooks";
import { FlamingoError } from "@flamingo/protocol";

/**
 * The ways into a Durable Object: the RPC methods its callers invoke, and the handlers the runtime
 * calls (`fetch`, `alarm`, `webSocket*`). Wrapping a class here gives every entry the same
 * treatment, so a method added later cannot forget it:
 *
 * - `prepare` runs before each entry (never before the methods an entry calls in turn, nor in the
 *   constructor's setup: {@link setUpDurableObject}), e.g. to make keys usable before the entry's
 *   synchronous storage transactions;
 * - a thrown `FlamingoError` crosses Workers RPC as its canonical envelope (RPC methods only).
 */

const RUNTIME_HANDLERS = ["fetch", "alarm", "webSocketMessage", "webSocketClose", "webSocketError"] as const;
export type RuntimeHandler = (typeof RUNTIME_HANDLERS)[number];
const RUNTIME_HANDLER_SET: ReadonlySet<string> = new Set(RUNTIME_HANDLERS);

/** Set while an entry runs, so the methods it calls in turn know they are not an entry. */
const insideCall = new AsyncLocalStorage<true>();

/**
 * Called with the error an RPC call into the object failed with: once per call, at the method
 * the caller invoked (not the helpers it went through), after any transaction it ran rolled back.
 */
export type RpcErrorHook<T> = (object: T, method: string, args: readonly unknown[], err: unknown) => void;

export interface EntryPointOptions<T> {
  onError?: RpcErrorHook<T>;
  /**
   * Runs before every entry. Returns `null` when there is nothing to wait for (the entry then runs
   * exactly as it would unwrapped, synchronously if it is synchronous), or a promise the entry
   * waits for; if it rejects, the entry fails with its error.
   */
  prepare?: (object: T, entry: string) => Promise<void> | null;
  /** Entries that run without `prepare` (they must not need what it prepares). */
  unprepared?: Iterable<string>;
  /** What a runtime handler does instead when `prepare` fails (by default it throws). */
  onPrepareFailed?: Partial<Record<RuntimeHandler, (object: T, args: readonly unknown[], err: unknown) => unknown>>;
}

/**
 * Run a Durable Object's one-time setup from its constructor, under `blockConcurrencyWhile` (the
 * only place it may be used). Every method of a class given to {@link defineEntryPoints} counts as
 * an entry when called from outside one, and the constructor is outside every entry: its setup
 * runs here as if inside one, so the methods it calls run as they are, synchronously, before any
 * entry (an entry's `prepare` would otherwise defer them past the setup, e.g. until keys load).
 */
export function setUpDurableObject(ctx: DurableObjectState, setup: () => Promise<void>): void {
  void ctx.blockConcurrencyWhile(() => insideCall.run(true, setup));
}

/** Wrap every entry of a Durable Object class (see the module comment). */
export function defineEntryPoints<T extends { prototype: object }>(DoClass: T, options: EntryPointOptions<T["prototype"]> = {}): T {
  const proto = DoClass.prototype as Record<string, unknown>;
  const unprepared = new Set(options.unprepared ?? []);
  const prepareFor = (object: T["prototype"], key: string): Promise<void> | null =>
    options.prepare && !unprepared.has(key) ? options.prepare(object, key) : null;

  for (const key of Object.getOwnPropertyNames(proto)) {
    if (key === "constructor") continue;
    const desc = Object.getOwnPropertyDescriptor(proto, key);
    if (!desc || typeof desc.value !== "function") continue;
    const orig = desc.value as (...args: unknown[]) => unknown;

    if (RUNTIME_HANDLER_SET.has(key)) {
      const onPrepareFailed = options.onPrepareFailed?.[key as RuntimeHandler];
      Object.defineProperty(proto, key, {
        ...desc,
        value(this: T["prototype"], ...args: unknown[]) {
          return insideCall.run(true, () => {
            const ready = prepareFor(this, key);
            if (!ready) return orig.apply(this, args);
            return ready.then(
              () => orig.apply(this, args),
              (err: unknown) => {
                if (onPrepareFailed) return onPrepareFailed(this, args, err);
                throw err;
              },
            );
          });
        },
      });
      continue;
    }

    Object.defineProperty(proto, key, {
      ...desc,
      value(this: T["prototype"], ...args: unknown[]) {
        const entry = insideCall.getStore() === undefined;
        const rethrow = (err: unknown): never => {
          if (entry) options.onError?.(this, key, args, err);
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
        if (!entry) return call();
        return insideCall.run(true, () => {
          let ready: Promise<void> | null;
          try {
            ready = prepareFor(this, key);
          } catch (err) {
            return rethrow(err);
          }
          return ready ? ready.then(call, rethrow) : call();
        });
      },
    });
  }
  return DoClass;
}

/** Wrap a Durable Object class whose entries need no preparation (errors keep their envelope). */
export function preserveFlamingoErrors<T extends { prototype: object }>(DoClass: T, onError?: RpcErrorHook<T["prototype"]>): T {
  return defineEntryPoints(DoClass, { onError });
}
