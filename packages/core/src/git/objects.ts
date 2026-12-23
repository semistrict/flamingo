import { createHash } from "node:crypto";

/**
 * Git object model helpers (SHA-1 object hashing, commit/tree/tag parsers, ref validation).
 */

export type GitObjectType = "commit" | "tree" | "blob" | "tag";

export interface GitObject {
  oid: string;
  type: GitObjectType;
  content: Uint8Array;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const OID_RE = /^[0-9a-f]{40}$/;

export function isValidOid(oid: string): boolean {
  return OID_RE.test(oid);
}

/** Validate a Git reference name (strict subset of `git check-ref-format`). */
export function isValidRefName(name: string): boolean {
  if (!name.startsWith("refs/") || name.length > 256) return false;
  if (name.endsWith("/") || name.endsWith(".") || name.endsWith(".lock")) return false;
  if (name.includes("..") || name.includes("@{") || name.includes("//")) return false;
  if (/[\x00-\x20\x7f~^:?*[\\]/.test(name)) return false;
  const segments = name.split("/");
  if (segments.length < 3) return false;
  for (const seg of segments) {
    if (!seg || seg.startsWith(".") || seg.endsWith(".lock")) return false;
  }
  return true;
}

/** Compute the canonical Git SHA-1 object ID (`sha1("<type> <byteLength>\0" + content)`). */
export function hashGitObject(type: GitObjectType, content: Uint8Array): string {
  const header = encoder.encode(`${type} ${content.byteLength}\0`);
  const hash = createHash("sha1");
  hash.update(header);
  hash.update(content);
  return hash.digest("hex");
}

export interface ParsedCommit {
  tree: string | null;
  parents: string[];
}

/** Extract `tree` and `parent` OIDs from a Git commit object body. */
export function parseCommitObject(content: Uint8Array): ParsedCommit {
  const text = decoder.decode(content);
  const headerEnd = text.indexOf("\n\n");
  const headerBlock = headerEnd === -1 ? text : text.slice(0, headerEnd);
  let tree: string | null = null;
  const parents: string[] = [];

  for (const line of headerBlock.split("\n")) {
    if (line.startsWith("tree ")) {
      const oid = line.slice(5).trim();
      if (isValidOid(oid)) tree = oid;
    } else if (line.startsWith("parent ")) {
      const oid = line.slice(7).trim();
      if (isValidOid(oid)) parents.push(oid);
    }
  }
  return { tree, parents };
}

export interface ParsedTreeEntry {
  mode: string;
  name: string;
  oid: string;
}

/** Parse binary Git tree entries (`<mode> <name>\0<20-byte raw sha1>`). */
export function parseTreeObject(content: Uint8Array): ParsedTreeEntry[] {
  const entries: ParsedTreeEntry[] = [];
  let offset = 0;
  while (offset < content.byteLength) {
    const spaceIdx = content.indexOf(0x20, offset);
    if (spaceIdx === -1) break;
    const nulIdx = content.indexOf(0x00, spaceIdx + 1);
    if (nulIdx === -1 || nulIdx + 21 > content.byteLength) break;
    const mode = decoder.decode(content.subarray(offset, spaceIdx));
    const name = decoder.decode(content.subarray(spaceIdx + 1, nulIdx));
    const oidBytes = content.subarray(nulIdx + 1, nulIdx + 21);
    let oid = "";
    for (let i = 0; i < 20; i++) {
      oid += oidBytes[i]!.toString(16).padStart(2, "0");
    }
    entries.push({ mode, name, oid });
    offset = nulIdx + 21;
  }
  return entries;
}

/** Extract target `object` OID from an annotated Git tag object body. */
export function parseTagObject(content: Uint8Array): { object: string | null } {
  const text = decoder.decode(content);
  const headerEnd = text.indexOf("\n\n");
  const headerBlock = headerEnd === -1 ? text : text.slice(0, headerEnd);
  for (const line of headerBlock.split("\n")) {
    if (line.startsWith("object ")) {
      const oid = line.slice(7).trim();
      if (isValidOid(oid)) return { object: oid };
    }
  }
  return { object: null };
}
