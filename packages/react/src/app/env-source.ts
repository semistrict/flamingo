import type { FlamingoEnv } from "@flamingo/client";
import type { ExternalStore } from "./connection.ts";
import { retryable } from "./retryable.ts";

/** Nothing tells a page that its bindings' connection broke, so it asks this often while it is looked at. */
const CHECK_EVERY = 30_000;

/**
 * The site's `env`, opened by the first component that uses it and shared by all. Everything reached
 * through it ends with its connection (a new version of Flamingo, a laptop asleep), so it is opened
 * again then, and the components render with the new one.
 */
export class EnvSource implements ExternalStore<Promise<FlamingoEnv>> {
  readonly #open: () => Promise<FlamingoEnv>;
  readonly #first;
  readonly #listeners = new Set<() => void>();
  #env: FlamingoEnv | null = null;
  /** What took the place of the first. */
  #latest: Promise<FlamingoEnv> | null = null;
  #checking: Promise<boolean> | null = null;
  #stopWatching: (() => void) | null = null;

  constructor(open: () => Promise<FlamingoEnv>) {
    this.#open = open;
    this.#first = retryable(async () => (this.#env = await open()));
  }

  /** Always a promise, as React wants `use()` called again after it waited. */
  get = () => this.#latest ?? this.#first.get();

  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    this.#stopWatching ??= this.#watch();
    return () => {
      this.#listeners.delete(listener);
      if (this.#listeners.size) return;
      this.#stopWatching?.();
      this.#stopWatching = null;
    };
  };

  /** Start again after the first connection failed. */
  retry(): void {
    this.#first.retry();
  }

  /** Whether its connection was gone. If so, there is a new one now, or will be once the network is back. */
  check = (): Promise<boolean> => (this.#checking ??= this.#replaceIfGone().finally(() => (this.#checking = null)));

  async #replaceIfGone(): Promise<boolean> {
    const env = this.#env;
    if (!env || (await answers(env))) return false;
    try {
      this.#env = await this.#open();
      this.#latest = settled(this.#env);
      env.close();
      for (const listener of [...this.#listeners]) listener();
    } catch {
      // Still offline. The next check tries again.
    }
    return true;
  }

  #watch(): () => void {
    const check = () => {
      if (document.visibilityState === "visible") void this.check();
    };
    const timer = setInterval(check, CHECK_EVERY);
    window.addEventListener("online", check);
    document.addEventListener("visibilitychange", check);
    return () => {
      clearInterval(timer);
      window.removeEventListener("online", check);
      document.removeEventListener("visibilitychange", check);
    };
  }
}

/** A promise whose value `use()` reads at once, so that components with the old `env` do not go back to waiting. */
function settled<T>(value: T): Promise<T> {
  return Object.assign(Promise.resolve(value), { status: "fulfilled", value });
}

/** Asks the connection what `env` holds, which it knows without looking anything up. */
async function answers(env: FlamingoEnv): Promise<boolean> {
  try {
    await (env.DB as unknown as { env(): Promise<unknown> }).env();
    return true;
  } catch {
    return false;
  }
}
