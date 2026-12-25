export interface Retryable<T> {
  /** The one promise of the value, the same on every call: what `use()` needs. */
  get(): Promise<T>;
  /** Forget a promise that failed, so that the next `get()` starts again. One that did not is kept. */
  retry(): void;
}

export function retryable<T>(load: () => Promise<T>): Retryable<T> {
  let promise: Promise<T> | null = null;
  let failed = false;
  return {
    get: () =>
      (promise ??= load().catch((error: unknown) => {
        failed = true;
        throw error;
      })),
    retry() {
      if (!failed) return;
      promise = null;
      failed = false;
    },
  };
}
