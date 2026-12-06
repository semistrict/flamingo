/** Size and count limits (kept free of schema code so browser bundles can import them cheaply). */
export const MAX_DOCUMENT_BYTES = 1_048_576; // 1 MiB
export const MAX_PROXY_ASSET_BYTES = 1_048_576; // 1 MiB
/** Largest file a direct (presigned) upload accepts: 5 GiB. */
export const MAX_ASSET_BYTES = 5 * 1024 * 1024 * 1024;
/**
 * Largest file a database that encrypts its data accepts. Its uploads go through the Worker (a
 * presigned URL would hand the object's key to the browser), so they are bounded by the smallest
 * request body the platform accepts on any plan: 100 MB (Cloudflare Free and Pro).
 */
export const MAX_ENCRYPTED_ASSET_BYTES = 100_000_000;
export const MAX_QUERY_LIMIT = 100;
export const DEFAULT_QUERY_LIMIT = 25;
/**
 * Most candidate documents (or vector entries to score) one query may read after index,
 * full-text or vector narrowing; a query needing more fails with `SCAN_LIMIT_EXCEEDED`.
 */
export const MAX_QUERY_SCAN_DOCUMENTS = 5000;
export const MAX_BATCH_OPS = 100;
export const MAX_IN_ITEMS = 30;
export const MAX_OR_BRANCHES = 10;
