/** Size and count limits (kept free of schema code so browser bundles can import them cheaply). */
export const MAX_DOCUMENT_BYTES = 1_048_576; // 1 MiB
export const MAX_PROXY_ASSET_BYTES = 1_048_576; // 1 MiB
/**
 * Largest file any database accepts: 5 GiB, uploaded through Flamingo in parts (a multipart
 * intent) when larger than one part.
 */
export const MAX_ASSET_BYTES = 5 * 1024 * 1024 * 1024;
export const MAX_QUERY_LIMIT = 100;
export const DEFAULT_QUERY_LIMIT = 25;
/**
 * Most candidate documents (or vector entries to score) one query may read after index,
 * full-text or vector narrowing; a query needing more fails with `SCAN_LIMIT_EXCEEDED`.
 */
export const MAX_QUERY_SCAN_DOCUMENTS = 5000;
/**
 * Most stored bytes one query may read for its candidates, within the document limit: their
 * document bodies as stored (and for vector search, the vector entries it scores). 16 MiB, so a
 * Worker never loads more than that however large the documents are, while one document of the
 * largest allowed size ({@link MAX_DOCUMENT_BYTES}) is always readable; a query needing more fails
 * with `SCAN_LIMIT_EXCEEDED`.
 */
export const MAX_QUERY_SCAN_BYTES = 16 * 1024 * 1024;
/** Most create/update/delete operations one batch may write. */
export const MAX_BATCH_OPS = 100;
/** Most `assert` / `assertQuery` preconditions one batch may check, besides its writes. */
export const MAX_BATCH_ASSERTS = 100;
export const MAX_IN_ITEMS = 30;
export const MAX_OR_BRANCHES = 10;
