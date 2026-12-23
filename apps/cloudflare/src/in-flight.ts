type Outcome<T> = { value: T } | { error: unknown };

/**
 * Loads under way in this isolate, shared by the requests that want the same thing at once.
 *
 * Never keep a bare promise in module state for other requests to await: the runtime settles a
 * promise only in the request that made it, so once that request ends (its client hung up, it
 * answered early) the promise is dead, its `finally` never runs, and awaiting it throws. Here a
 * dead load is replaced: one waiter loads again and the others join it. A load that itself fails
 * fails for everyone who waited, and is not kept. Keep finished values in a cache of their own.
 */
export class InFlight<T> {
  readonly #loads = new Map<string, Promise<Outcome<T>>>();

  async run(key: string, load: () => Promise<T>): Promise<T> {
    for (let shared = this.#loads.get(key); shared; shared = this.#loads.get(key)) {
      let outcome: Outcome<T>;
      try {
        outcome = await shared;
      } catch {
        // Loads never reject (see `settled`), so the request that made this one is gone.
        this.#forget(key, shared);
        continue;
      }
      return unwrap(outcome);
    }
    const own = settled(load);
    this.#loads.set(key, own);
    const outcome = await own;
    this.#forget(key, own);
    return unwrap(outcome);
  }

  /** Let later callers load afresh; whoever is waiting already still gets what they wait for. */
  clear(): void {
    this.#loads.clear();
  }

  #forget(key: string, load: Promise<Outcome<T>>): void {
    if (this.#loads.get(key) === load) this.#loads.delete(key);
  }
}

async function settled<T>(load: () => Promise<T>): Promise<Outcome<T>> {
  try {
    return { value: await load() };
  } catch (error) {
    return { error };
  }
}

function unwrap<T>(outcome: Outcome<T>): T {
  if ("error" in outcome) throw outcome.error;
  return outcome.value;
}
