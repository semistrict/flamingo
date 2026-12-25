import { generateKeyBetween } from "fractional-indexing";
import { authorError } from "../author-error.ts";

/**
 * A text that sorts between two others, so that moving one record writes only that record:
 * `rankBetween(previous?.data.rank, next?.data.rank)`. Without the one it sorts before all, without the
 * other after all.
 */
export function rankBetween(previous: string | null | undefined, next: string | null | undefined): string {
  const [low, high] = [previous ?? null, next ?? null];
  try {
    // Two that were put in the same place at the same time have the same rank: just after them, then.
    if (low !== null && high !== null && low >= high) return generateKeyBetween(low, `${low}V`);
    return generateKeyBetween(low, high);
  } catch {
    throw authorError(
      `rankBetween() goes on from ranks that it made itself, not from ${JSON.stringify([low, high])}. Give each record one, in order: let rank; for (const record of records) { rank = rankBetween(rank); … }`,
    );
  }
}
