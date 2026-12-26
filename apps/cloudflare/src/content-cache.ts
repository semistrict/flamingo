/** How browsers may keep a response that carries a site's content. */

/** Asked for again on every use; its `ETag` makes that a cheap `304`. */
export const REVALIDATE_EACH_USE = "private, no-cache";
const NOT_STORED = "private, no-store";
const NEVER_CHANGES = "private, max-age=31536000, immutable";

/**
 * For what may change, or be taken from its viewer, under the same URL: files in records, HTML
 * pages, a site's preview image. `requested` is what the site asks for (if anything).
 */
export function contentCacheControl(requested: string | null = null): string {
  return asksNotToStore(requested) ? NOT_STORED : REVALIDATE_EACH_USE;
}

/** For a file whose URL names the version of the site it belongs to. */
export function versionedFileCacheControl(requested: string | null = null): string {
  return asksNotToStore(requested) ? NOT_STORED : NEVER_CHANGES;
}

function asksNotToStore(requested: string | null): boolean {
  return requested !== null && /(^|,)\s*no-store\s*(,|$)/i.test(requested);
}
