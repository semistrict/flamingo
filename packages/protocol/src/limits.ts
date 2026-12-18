import { FlamingoError } from "./errors.ts";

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
export const DEFAULT_LIVE_QUERY_LIMIT = 50;

/** Only omission selects the default. In particular, null is not a valid wire limit. */
export function validateQueryLimit(limit?: unknown, defaultLimit = DEFAULT_QUERY_LIMIT): number {
  const value = limit === undefined ? defaultLimit : limit;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_QUERY_LIMIT) {
    throw new FlamingoError("INVALID_QUERY", `Query limit must be an integer in 1..${MAX_QUERY_LIMIT}.`, {
      details: { min: 1, max: MAX_QUERY_LIMIT },
      hint: `Omit limit or choose a whole number between 1 and ${MAX_QUERY_LIMIT}.`,
    });
  }
  return value;
}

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
export const MAX_BATCH_OPS = 100;
export const MAX_IN_ITEMS = 30;
export const MAX_OR_BRANCHES = 10;
