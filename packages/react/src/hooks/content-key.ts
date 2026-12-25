/** The same text for values with the same content, whatever the order of their keys. */
export function contentKey(value: unknown): string {
  return JSON.stringify(value, (_key, part: unknown) =>
    part && typeof part === "object" && !Array.isArray(part)
      ? Object.fromEntries(Object.entries(part).sort(([a], [b]) => (a < b ? -1 : 1)))
      : part,
  );
}

/** The key of something a hook asks for, or null while the page wants nothing: `useLoad(connected && repo, …)`. */
export function wantedKey(key: unknown): string | null {
  return key === null || key === undefined || key === false ? null : contentKey(key);
}
