/** Request-local durations in milliseconds. Use fixed metric names, never viewer or route data. */
export class ServerTiming {
  readonly #entries: string[] = [];
  readonly #start = performance.now();

  mark(name: string, start = this.#start): void {
    this.#entries.push(`${name};dur=${(performance.now() - start).toFixed(1)}`);
  }

  async measure<T>(name: string, run: () => Promise<T>): Promise<T> {
    const start = performance.now();
    try {
      return await run();
    } finally {
      this.mark(name, start);
    }
  }

  header(): string {
    return this.#entries.join(", ");
  }
}
