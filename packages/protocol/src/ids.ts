const CROCKFORD_BASE32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export const ID_PREFIXES = {
  org: "org",
  tenant: "tnt",
  database: "db",
  folder: "fld",
  user: "usr",
  member: "mem",
  agent: "agt",
  session: "ses",
  record: "rec",
  asset: "ast",
  checkpoint: "chk",
  event: "evt",
  key: "key",
  identity: "idn",
  secretRequest: "sreq",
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
  tenantId: string;
  keyId: string;
  secret: string;
  raw: string;
}

/**
 * Format prefix-routed API keys: `flg_<orgId>_<keyId>_<secret>`.
 * Because `orgId` (`org_...` or legacy `tnt_...`) and `keyId` (`key_...`) themselves contain an underscore,
 * we parse them deterministically by prefix markers.
 */
export function formatApiKey(orgId: string, keyId: string, secret: string): string {
  return `flg_${orgId}_${keyId}_${secret}`;
}

export function parseApiKey(raw: string): ParsedApiKey | null {
  if (!raw.startsWith("flg_")) return null;
  const match = /^flg_((?:org|tnt)_[A-Za-z0-9]+)_(key_[A-Za-z0-9]+)_([a-fA-F0-9]{16,128})$/.exec(raw);
  if (!match) return null;
  return {
    orgId: match[1]!,
    tenantId: match[1]!,
    keyId: match[2]!,
    secret: match[3]!,
    raw,
  };
}

/**
 * Deterministic Durable Object name helpers matching docs/architecture.md.
 * Note: `org()` preserves the `tnt:` storage key prefix so existing live Cloudflare SQLite DO
 * instances survive the `TenantDO -> OrgDO` class migration with zero data loss.
 */
export const doNames = {
  org: (orgId: string) => `tnt:${orgId}`,
  tenant: (tenantId: string) => `tnt:${tenantId}`,
  user: (userId: string) => `usr:${userId}`,
  member: (orgId: string, principalId: string) => `mem:${orgId}:${principalId}`,
  database: (orgId: string, databaseId: string) => `db:${orgId}:${databaseId}`,
} as const;
