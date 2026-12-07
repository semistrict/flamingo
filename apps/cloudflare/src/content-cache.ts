/**
 * How browsers may keep a response that carries a database's content (a file, a hosted page, the
 * site preview).
 *
 * Every database encrypts its data, and must stop serving its content within the revocation
 * window once its organization's key is revoked, browser caches included: every such response is
 * revalidated on each use (`no-cache`; its `ETag` makes revalidation a cheap `304`, and the
 * revalidating request reaches the database, which refuses it once the key is revoked), or not
 * stored at all where the response asks for that.
 */

/** Revalidated on every use. */
export const REVALIDATE_EACH_USE = "private, no-cache";

/** The `Cache-Control` of a response carrying a database's content, given what it asks for (if anything). */
export function contentCacheControl(requested: string | null = null): string {
  return requested !== null && /(^|,)\s*no-store\s*(,|$)/i.test(requested) ? "private, no-store" : REVALIDATE_EACH_USE;
}
