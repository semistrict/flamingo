/**
 * `try` and `finally` for the functions of components and hooks: React Compiler does not compile a
 * component that has them in it, and so it would remember nothing.
 */

/** Runs `work` and then `cleanUp`, whether it worked or not. */
export async function withCleanup<T>(work: () => Promise<T>, cleanUp: () => void): Promise<T> {
  try {
    return await work();
  } finally {
    cleanUp();
  }
}

/** Runs `work`, and has `setPending` say so until it is over. */
export function whilePending<T>(setPending: (pending: boolean) => void, work: () => Promise<T>): Promise<T> {
  setPending(true);
  return withCleanup(work, () => setPending(false));
}
