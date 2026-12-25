import { FlamingoError } from "./errors.ts";

/** Size and count limits (kept free of schema code so browser bundles can import them cheaply). */
export const MAX_DOCUMENT_BYTES = 1_048_576; // 1 MiB
export const MAX_PROXY_ASSET_BYTES = 1_048_576; // 1 MiB
/** Largest PNG accepted as the preview image of a site. */
export const MAX_SITE_PREVIEW_BYTES = 2 * 1024 * 1024; // 2 MiB
/**
 * Largest file any database accepts: 5 GiB, uploaded through Flamingo in parts (a multipart
 * intent) when larger than one part.
 */
export const MAX_ASSET_BYTES = 5 * 1024 * 1024 * 1024;
export const MAX_QUERY_LIMIT = 100;
export const DEFAULT_QUERY_LIMIT = 25;
export const MAX_LIVE_QUERY_LIMIT = 1000;
export const DEFAULT_LIVE_QUERY_LIMIT = 50;

export function validateQueryLimit(limit?: unknown, defaultLimit = DEFAULT_QUERY_LIMIT): number {
  return validateLimit(limit, defaultLimit, MAX_QUERY_LIMIT);
}

export function validateLiveQueryLimit(limit?: unknown): number {
  return validateLimit(limit, DEFAULT_LIVE_QUERY_LIMIT, MAX_LIVE_QUERY_LIMIT);
}

/** Parse a text option at the CLI boundary. Wire inputs must already be numbers. */
export function parseLiveQueryLimit(raw?: string): number {
  return validateLiveQueryLimit(raw === undefined ? undefined : Number(raw));
}

/** Only omission selects the default. In particular, null is not a valid wire limit. */
function validateLimit(limit: unknown, defaultLimit: number, max: number): number {
  const value = limit === undefined ? defaultLimit : limit;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) {
    throw new FlamingoError("INVALID_QUERY", `Query limit must be an integer in 1..${max}.`, {
      details: { min: 1, max },
      hint: `Omit limit or choose a whole number between 1 and ${max}.`,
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
/** Most writes, and most documents read, in one transaction of a binding (`this.env.DB.transaction()`). */
export const MAX_TRANSACTION_OPS = 500;
export const MAX_TRANSACTION_READS = 1000;
export const MAX_IN_ITEMS = 30;
export const MAX_OR_BRANCHES = 10;

export const MAX_PRESENCE_ROOMS_PER_SOCKET = 8;
export const MAX_PRESENCE_ROOM_NAME_LEN = 64;
export const MAX_PRESENCE_STATE_BYTES = 4096;
export const MAX_PRESENCE_EVENT_NAME_LEN = 64;

/** At most this many site log entries are sent at once. */
export const MAX_SITE_LOG_BATCH = 50;
