const CROCKFORD_BASE32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export const ID_PREFIXES = {
  org: "org",
  site: "site",
  folder: "fld",
  user: "usr",
  member: "mem",
  team: "tm",
  agent: "agt",
  session: "ses",
  record: "rec",
  asset: "ast",
  upload: "upl",
  checkpoint: "chk",
  build: "bld",
  event: "evt",
  key: "key",
  dataKey: "dk",
  identity: "idn",
  secretRequest: "sreq",
  deviceLogin: "dvl",
  audit: "aud",
} as const;

export type IdKind = keyof typeof ID_PREFIXES;
export type IdPrefix = (typeof ID_PREFIXES)[IdKind];

function encodeTime(ms: number, length: number): string {
  let value = Math.floor(ms);
  const chars = new Array<string>(length);
  for (let i = length - 1; i >= 0; i--) {
    chars[i] = CROCKFORD_BASE32[value % 32]!;
    value = Math.floor(value / 32);
  }
  return chars.join("");
}

function encodeRandom(length: number): string {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < length; i++) {
    out += CROCKFORD_BASE32[bytes[i]! & 31]!;
  }
  return out;
}

/** Generate a lexicographically time-sortable ULID-style prefixed ID using Web Crypto. */
export function createId(kind: IdKind, nowMs: number = Date.now()): string {
  const prefix = ID_PREFIXES[kind];
  return `${prefix}_${encodeTime(nowMs, 10)}${encodeRandom(16)}`;
}

/**
 * Make a generator of `createId`-style IDs that also sort in creation order when several share a
 * millisecond: within one, each ID's random part is the previous one's plus one (monotonic ULID).
 * Use it where rows are ordered by time and then ID, such as audit logs.
 */
export function monotonicIdFactory(kind: IdKind): (nowMs?: number) => string {
  const prefix = ID_PREFIXES[kind];
  let lastMs = Number.NaN;
  let random = "";
  return (nowMs = Date.now()) => {
    if (nowMs === lastMs) {
      random = incrementBase32(random);
    } else {
      lastMs = nowMs;
      random = encodeRandom(16);
    }
    return `${prefix}_${encodeTime(nowMs, 10)}${random}`;
  };
}

/** The next Crockford base32 string of the same length (wraps to all zeros after the largest). */
function incrementBase32(value: string): string {
  const digits = value.split("");
  for (let i = digits.length - 1; i >= 0; i--) {
    const next = CROCKFORD_BASE32.indexOf(digits[i]!) + 1;
    if (next < CROCKFORD_BASE32.length) {
      digits[i] = CROCKFORD_BASE32[next]!;
      return digits.join("");
    }
    digits[i] = CROCKFORD_BASE32[0]!;
  }
  return digits.join("");
}

export function generateSecret(byteLength = 24): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  let hex = "";
  for (const b of bytes) {
    hex += b.toString(16).padStart(2, "0");
  }
  return hex;
}

export interface ParsedApiKey {
  orgId: string;
  keyId: string;
  secret: string;
  raw: string;
}

/**
 * Format prefix-routed API keys: `flg_<orgId>_<keyId>_<secret>`.
 * Because `orgId` (`org_...`) and `keyId` (`key_...`) themselves contain an underscore,
 * we parse them deterministically by prefix markers.
 */
export function formatApiKey(orgId: string, keyId: string, secret: string): string {
  return `flg_${orgId}_${keyId}_${secret}`;
}

export function parseApiKey(raw: string): ParsedApiKey | null {
  if (!raw.startsWith("flg_")) return null;
  const match = /^flg_(org_[A-Za-z0-9]+)_(key_[A-Za-z0-9]+)_([a-fA-F0-9]{16,128})$/.exec(raw);
  if (!match) return null;
  return {
    orgId: match[1]!,
    keyId: match[2]!,
    secret: match[3]!,
    raw,
  };
}

/** Canonical site ID format (`site_...`). */
export const SITE_ID_PATTERN = /^site_[A-Za-z0-9_-]{1,80}$/;

/** Returns true when `id` is a syntactically valid Flamingo site ID (`site_...`). */
export function isValidSiteId(id: string): boolean {
  return SITE_ID_PATTERN.test(id);
}

/**
 * Deterministic Durable Object name helpers matching docs/architecture.md.
 */
export const doNames = {
  org: (orgId: string) => `org:${orgId}`,
  user: (userId: string) => `usr:${userId}`,
  member: (orgId: string, principalId: string) => `mem:${orgId}:${principalId}`,
  site: (orgId: string, siteId: string) => `site:${orgId}:${siteId}`,
  /** A pending device login, kept by a `UserDO` of its own until it is redeemed or expires. */
  deviceCode: (userCode: string) => `dev:${userCode}`,
  /** An organization URL slug (`slug:<orgSlug>`), kept by a `UserDO` of its own for zero-registry lookup. */
  orgSlug: (slug: string) => `slug:${slug}`,
} as const;
