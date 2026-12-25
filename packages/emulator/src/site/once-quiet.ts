/** How long after its last change a file counts as written. Editors take a few milliseconds. */
const QUIET_MS = 60;
/** When something never stops changing, what is there after this many looks has to do. */
const MAX_LOOKS = 20;

export interface Look<T> {
  found: T;
  /** When anything that was looked at last changed (`ctimeMs`). */
  changedAt: number;
}

/**
 * What `look` finds once nothing it looks at has changed for a moment. While a file is being saved
 * it is empty, half-written, or gone and about to be replaced, and none of that is worth showing.
 */
export async function onceQuiet<T>(look: () => Promise<Look<T>>): Promise<T> {
  for (let looks = 1; ; looks++) {
    const { found, changedAt } = await look();
    const quietFor = Date.now() - changedAt;
    // Long before the change is a clock that was set back, not a change under way.
    if (Math.abs(quietFor) >= QUIET_MS || looks === MAX_LOOKS) return found;
    await new Promise((resolve) => setTimeout(resolve, QUIET_MS - quietFor));
  }
}
