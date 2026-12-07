/**
 * Run `task` with a pending marker set (a "Saving…" flag, the ID of the row being changed), and
 * clear it however the task ends.
 *
 * Components use this instead of their own `try`/`finally`, which React Compiler cannot compile:
 * a component whose body holds one is skipped entirely.
 */
export async function whilePending<T>(
  mark: (pending: boolean) => void,
  task: () => Promise<T>,
): Promise<T> {
  mark(true);
  try {
    return await task();
  } finally {
    mark(false);
  }
}

/** A thrown value's message, for showing a failed request to the user. */
export function errorMessage(err: unknown, fallback = "Network error"): string {
  return err instanceof Error ? err.message : fallback;
}
