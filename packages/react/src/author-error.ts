/** A mistake in the app's own code: what is wrong, and what to write instead. */
export function authorError(message: string): Error {
  return new Error(`[flamingo] ${message}`);
}

const reported = new Set<string>();

/** Report a mistake the app can go on with, once, and only to its author (the development build). */
export function reportToAuthor(message: string): void {
  if (process.env.NODE_ENV === "production" || reported.has(message)) return;
  reported.add(message);
  console.error(`[flamingo] ${message}`);
}
