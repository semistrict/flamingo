/**
 * How long browsers may keep a response that carries a database's content (a file, a hosted page,
 * the site preview) without asking again.
 *
 * A database that encrypts its data must stop serving its content within the revocation window
 * once its organization's key is revoked, browser caches included: every such response is
 * revalidated on each use (`no-cache`; its `ETag` makes revalidation a cheap `304`, and the
 * revalidating request reaches the database, which refuses it once the key is revoked). A plain
 * database keeps the caching each kind of response asks for.
 */

/** Downloads of a plain database's files. */
export const PLAIN_DOWNLOAD_CACHE_CONTROL = "private, max-age=300";

/** Revalidated on every use. */
const REVALIDATE_EACH_USE = "private, no-cache";

/** The `Cache-Control` of a response carrying a database's content (`plain`: what a plain database sends). */
export function contentCacheControl(encryptsData: boolean, plain: string): string {
  if (!encryptsData) return plain;
  return /(^|,)\s*no-store\s*(,|$)/i.test(plain) ? "private, no-store" : REVALIDATE_EACH_USE;
}
