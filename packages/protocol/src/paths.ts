import { FlamingoError } from "./errors.ts";

/** A collection name, optionally prefixed by a namespace: `posts` or `crm:contacts`. */
const COLLECTION_SEGMENT_RE = /^(?:([a-zA-Z][a-zA-Z0-9_-]{0,31}):)?[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;
const SYSTEM_COLLECTION_SEGMENT_RE = /^_[a-zA-Z][a-zA-Z0-9_-]{0,62}$/;
const DOC_ID_RE = /^[a-zA-Z0-9._-]{1,128}$/;

/** Namespace reserved for Flamingo's built-in collections (`flamingo:<name>`). */
export const RESERVED_NAMESPACE = "flamingo";

/** Special built-in collection that turns a DatabaseDO into a hosted static site. */
export const RESERVED_PAGES_COLLECTION = `${RESERVED_NAMESPACE}:pages`;

/** Built-in collection of outside APIs (host -> credential mappings) that hosted pages may call. */
export const RESERVED_APIS_COLLECTION = `${RESERVED_NAMESPACE}:apis`;

/**
 * Built-in collection of stored bindings: each document is a module whose class becomes
 * `env.<NAME>` in `code_execute` code (and in other bindings): one instance per run, in an isolate
 * of its own, trusted to reach the database with no Security Rules.
 */
export const RESERVED_BINDINGS_COLLECTION = `${RESERVED_NAMESPACE}:bindings`;

/** Built-in collection of native hosted-page comment threads, replies, and reactions. */
export const RESERVED_COMMENTS_COLLECTION = `${RESERVED_NAMESPACE}:comments`;

/** Built-in collections of the reserved namespace; they only exist at the top level. */
const RESERVED_COLLECTIONS: ReadonlySet<string> = new Set([
  RESERVED_PAGES_COLLECTION,
  RESERVED_APIS_COLLECTION,
  RESERVED_BINDINGS_COLLECTION,
  RESERVED_COMMENTS_COLLECTION,
]);

/** Whether a collection or document path lives in the reserved `flamingo:` namespace. */
export function isReservedPath(path: string): boolean {
  return normalizePath(path).startsWith(`${RESERVED_NAMESPACE}:`);
}

/** Whether a collection or document path belongs to the built-in `flamingo:comments` collection tree. */
export function isCommentsPath(path: string): boolean {
  const normalized = normalizePath(path);
  return normalized === RESERVED_COMMENTS_COLLECTION || normalized.startsWith(`${RESERVED_COMMENTS_COLLECTION}/`);
}

/** Normalize an agent or user display name into a lowercase `@handle` slug. */
export function slugifyMentionHandle(raw: string): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/^@+/, "")
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return slug || "agent";
}

const GENERIC_AGENT_DISPLAY_NAMES: ReadonlySet<string> = new Set([
  "flamingo-cli",
  "flamingo",
  "mcp-client",
  "mcp",
  "client",
  "cli",
  "agent",
  "unknown",
  "default",
]);

/** Whether an agent display name is missing or a generic CLI/transport placeholder. */
export function isGenericAgentDisplayName(raw: string | null | undefined): boolean {
  if (!raw || !raw.trim()) return true;
  const normalized = raw.trim().toLowerCase().replace(/[\s_]+/g, "-");
  return GENERIC_AGENT_DISPLAY_NAMES.has(normalized);
}

export interface ParsedCollectionPath {
  /** Normalized collection path, e.g. `users/usr_1/posts` */
  collectionPath: string;
  /** Leaf collection name, e.g. `posts` */
  collectionName: string;
  /** Individual path segments */
  segments: string[];
}

export interface ParsedDocumentPath {
  /** Normalized full document path, e.g. `users/usr_1/posts/rec_1` */
  documentPath: string;
  /** Parent collection path, e.g. `users/usr_1/posts` */
  collectionPath: string;
  /** Leaf collection name, e.g. `posts` */
  collectionName: string;
  /** Document ID, e.g. `rec_1` */
  id: string;
  /** Individual path segments */
  segments: string[];
}

export function normalizePath(raw: string): string {
  return raw.replace(/^\/+|\/+$/g, "");
}

/**
 * Validate one collection segment. `topLevel` is whether it is the first segment of a path:
 * built-in `flamingo:` collections exist only there.
 */
export function validateCollectionName(name: string, allowSystem = false, topLevel = true): void {
  const match = COLLECTION_SEGMENT_RE.exec(name);
  if (!match && !(allowSystem && SYSTEM_COLLECTION_SEGMENT_RE.test(name))) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Invalid collection segment '${name}'. Use 'name' or 'namespace:name', each matching ^[a-zA-Z][a-zA-Z0-9_-]* (leading '_' is reserved).`,
      { details: { segment: name } },
    );
  }
  if (match?.[1] === RESERVED_NAMESPACE && (!topLevel || !RESERVED_COLLECTIONS.has(name))) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `The '${RESERVED_NAMESPACE}:' namespace is reserved for built-in top-level collections (${[...RESERVED_COLLECTIONS].join(", ")}).`,
      { details: { segment: name } },
    );
  }
}

export function validateDocumentId(id: string): void {
  if (!DOC_ID_RE.test(id) || id === "." || id === "..") {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Invalid document ID '${id}'. Must match ^[a-zA-Z0-9._-]{1,128}$ (and cannot be '.' or '..').`,
      { details: { id } },
    );
  }
}

/**
 * Parse a nested collection path with an odd number of segments:
 * `posts`, `users/usr_1/posts`, `sessions/ses_1/tasks`, etc.
 */
export function parseCollectionPath(raw: string, options?: { allowSystem?: boolean }): ParsedCollectionPath {
  const normalized = normalizePath(raw);
  if (!normalized) {
    throw new FlamingoError("INVALID_QUERY", "Collection path cannot be empty.");
  }
  const segments = normalized.split("/");
  if (segments.length % 2 !== 1) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Collection path '${raw}' must have an odd number of segments (collection[/docId/subcollection]...).`,
      { details: { path: raw, segments } },
    );
  }
  const allowSystem = options?.allowSystem ?? false;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    if (i % 2 === 0) {
      validateCollectionName(seg, allowSystem, i === 0);
    } else {
      validateDocumentId(seg);
    }
  }
  return {
    collectionPath: normalized,
    collectionName: segments[segments.length - 1]!,
    segments,
  };
}

/**
 * Parse a nested document path with an even number of segments:
 * `posts/rec_1`, `users/usr_1/posts/rec_1`, etc.
 */
export function parseDocumentPath(raw: string, options?: { allowSystem?: boolean }): ParsedDocumentPath {
  const normalized = normalizePath(raw);
  if (!normalized) {
    throw new FlamingoError("INVALID_QUERY", "Document path cannot be empty.");
  }
  const segments = normalized.split("/");
  if (segments.length < 2 || segments.length % 2 !== 0) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Document path '${raw}' must have an even number of segments (collection/docId/...).`,
      { details: { path: raw, segments } },
    );
  }
  const allowSystem = options?.allowSystem ?? false;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    if (i % 2 === 0) {
      validateCollectionName(seg, allowSystem, i === 0);
    } else {
      validateDocumentId(seg);
    }
  }
  const id = segments[segments.length - 1]!;
  const collectionSegments = segments.slice(0, -1);
  return {
    documentPath: normalized,
    collectionPath: collectionSegments.join("/"),
    collectionName: collectionSegments[collectionSegments.length - 1]!,
    id,
    segments,
  };
}

/**
 * Match a path template such as `sessions/{sessionId}/messages/{msgId}` (or `{path=**}`)
 * against a concrete document or collection path, returning extracted params or null.
 */
export function matchPathTemplate(
  template: string,
  concretePath: string,
): Record<string, string> | null {
  const tplSegs = normalizePath(template).split("/").filter(Boolean);
  const pathSegs = normalizePath(concretePath).split("/").filter(Boolean);
  const params: Record<string, string> = {};

  let ti = 0;
  let pi = 0;
  while (ti < tplSegs.length) {
    const tpl = tplSegs[ti]!;
    const wildcardMatch = /^\{([a-zA-Z_][a-zA-Z0-9_]*)=\*\*\}$/.exec(tpl);
    if (wildcardMatch) {
      if (pi >= pathSegs.length) return null;
      params[wildcardMatch[1]!] = pathSegs.slice(pi).join("/");
      return params;
    }
    if (pi >= pathSegs.length) return null;
    const paramMatch = /^\{([a-zA-Z_][a-zA-Z0-9_]*)\}$/.exec(tpl);
    if (paramMatch) {
      params[paramMatch[1]!] = pathSegs[pi]!;
    } else if (tpl !== pathSegs[pi]) {
      return null;
    }
    ti++;
    pi++;
  }
  return pi === pathSegs.length ? params : null;
}
