/** Size and count limits (kept free of schema code so browser bundles can import them cheaply). */
export const MAX_DOCUMENT_BYTES = 1_048_576; // 1 MiB
export const MAX_PROXY_ASSET_BYTES = 1_048_576; // 1 MiB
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
