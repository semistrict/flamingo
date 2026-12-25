import { createHash } from "node:crypto";

/**
 * Git object model helpers (SHA-1 object hashing, commit/tree/tag parsers, ref validation).
 */

export type GitObjectType = "commit" | "tree" | "blob" | "tag";

/** Whether a tree entry's mode names a directory (Git writes `40000`; some tools print `040000`). */
export function isTreeMode(mode: string): boolean {
  return mode === "40000" || mode === "040000";
}

/** Whether a tree entry's mode names a regular file, executable or not. */
export function isFileMode(mode: string): boolean {
  return mode === "100644" || mode === "100755";
}

/** The mode of a tree entry naming a commit of another repository (a submodule), never stored here. */
export const GITLINK_MODE = "160000";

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

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/** Build a canonical Git blob object from UTF-8 text or raw bytes. */
export function createGitBlob(content: Uint8Array | string): GitObject {
  const bytes = typeof content === "string" ? encoder.encode(content) : content;
  return { oid: hashGitObject("blob", bytes), type: "blob", content: bytes };
}

/**
 * Build a canonical Git tree object from entries, sorted according to Git's tree-entry ordering
 * (directories compare as `name + "/"`).
 */
export function createGitTree(entries: ReadonlyArray<ParsedTreeEntry>): GitObject {
  const sorted = [...entries].sort((a, b) => {
    const aKey = isTreeMode(a.mode) ? `${a.name}/` : a.name;
    const bKey = isTreeMode(b.mode) ? `${b.name}/` : b.name;
    return aKey < bKey ? -1 : aKey > bKey ? 1 : 0;
  });

  const chunks: Uint8Array[] = [];
  let totalLength = 0;
  for (const entry of sorted) {
    // Git strips leading zero on tree directory modes ("040000" -> "40000").
    const normalizedMode = isTreeMode(entry.mode) ? "40000" : entry.mode;
    const prefix = encoder.encode(`${normalizedMode} ${entry.name}\0`);
    const rawOid = hexToBytes(entry.oid);
    chunks.push(prefix, rawOid);
    totalLength += prefix.byteLength + rawOid.byteLength;
  }

  const content = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    content.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { oid: hashGitObject("tree", content), type: "tree", content };
}

/** Build a canonical Git commit object. */
export function createGitCommit(input: {
  tree: string;
  parents?: readonly string[];
  author?: string;
  committer?: string;
  message: string;
  timestampSec?: number;
}): GitObject {
  const ts = Math.floor(input.timestampSec ?? Date.now() / 1000);
  const author = input.author ?? "Flamingo <flamingo@local>";
  const committer = input.committer ?? author;
  const lines = [`tree ${input.tree}`];
  for (const parent of input.parents ?? []) {
    lines.push(`parent ${parent}`);
  }
  lines.push(`author ${author} ${ts} +0000`);
  lines.push(`committer ${committer} ${ts} +0000`);
  lines.push("");
  lines.push(input.message.endsWith("\n") ? input.message : `${input.message}\n`);
  const content = encoder.encode(lines.join("\n"));
  return { oid: hashGitObject("commit", content), type: "commit", content };
}

/**
 * Convert a flat map of slash-separated relative paths (e.g. `"index.html"`, `"assets/app.js"`)
 * into canonical Git blob and tree objects, returning the root tree OID and all objects to store.
 */
export function buildGitTreeFromFiles(
  files: ReadonlyMap<string, Uint8Array | string> | Readonly<Record<string, Uint8Array | string>>,
): { rootTreeOid: string; objects: GitObject[] } {
  interface DirNode {
    dirs: Map<string, DirNode>;
    files: Map<string, GitObject>;
  }
  const root: DirNode = { dirs: new Map(), files: new Map() };
  const byOid = new Map<string, GitObject>();

  const entries = files instanceof Map ? [...files.entries()] : Object.entries(files);
  for (const [rawPath, body] of entries) {
    const clean = String(rawPath).replace(/^\/+|\/+$/g, "");
    if (!clean) continue;
    const segments = clean.split("/").filter(Boolean);
    if (segments.some((s: string) => s === "." || s === "..")) continue;
    let node = root;
    for (let i = 0; i < segments.length - 1; i++) {
      const dirName = segments[i]!;
      let child = node.dirs.get(dirName);
      if (!child) {
        child = { dirs: new Map(), files: new Map() };
        node.dirs.set(dirName, child);
      }
      node = child;
    }
    const fileName = segments[segments.length - 1]!;
    const blob = createGitBlob(body);
    byOid.set(blob.oid, blob);
    node.files.set(fileName, blob);
  }

  const buildDir = (node: DirNode): GitObject => {
    const treeEntries: ParsedTreeEntry[] = [];
    for (const [name, child] of node.dirs) {
      const subtree = buildDir(child);
      treeEntries.push({ mode: "40000", name, oid: subtree.oid });
    }
    for (const [name, blob] of node.files) {
      treeEntries.push({ mode: "100644", name, oid: blob.oid });
    }
    const tree = createGitTree(treeEntries);
    byOid.set(tree.oid, tree);
    return tree;
  };

  const rootTree = buildDir(root);
  return { rootTreeOid: rootTree.oid, objects: [...byOid.values()] };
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

export const DEFAULT_MAX_REACHABLE_OBJECTS = 50_000;
export const DEFAULT_MAX_REACHABLE_BYTES = 128 * 1024 * 1024;

export interface GitObjectReader {
  readObject(oid: string): Promise<GitObject | null>;
}

export interface CollectReachableOptions {
  /** Maximum number of objects to collect (default: 50,000). */
  maxObjects?: number;
  /** Maximum total bytes across collected objects (default: 128 MiB). */
  maxBytes?: number;
}

export interface CollectReachableOidsOptions {
  /** Maximum number of reachable objects to visit (default: 50,000). */
  maxObjects?: number;
  /** Optional target OIDs; traversal stops early as soon as all targets are found. */
  stopWhenFound?: ReadonlySet<string>;
}

/**
 * Walk the Git object graph starting from `roots`, skipping any OID in `exclude`.
 * Uses an O(1) index cursor and enforces object-count and byte-size safety bounds.
 */
export async function collectReachableObjects(
  store: GitObjectReader,
  roots: readonly string[],
  exclude: ReadonlySet<string> = new Set(),
  options: CollectReachableOptions = {},
): Promise<GitObject[]> {
  const maxObjects = options.maxObjects ?? DEFAULT_MAX_REACHABLE_OBJECTS;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_REACHABLE_BYTES;
  const visited = new Set<string>(exclude);
  const queue: string[] = [];
  const collected: GitObject[] = [];
  let totalBytes = 0;

  for (const oid of roots) {
    if (!visited.has(oid)) {
      visited.add(oid);
      queue.push(oid);
    }
  }

  let head = 0;
  while (head < queue.length) {
    const oid = queue[head++]!;
    const obj = await store.readObject(oid);
    if (!obj) continue;

    if (collected.length + 1 > maxObjects) {
      throw new Error(`Git object graph traversal exceeded maximum limit of ${maxObjects} objects.`);
    }
    totalBytes += obj.content.byteLength;
    if (totalBytes > maxBytes) {
      throw new Error(`Git object graph traversal exceeded maximum limit of ${maxBytes} bytes.`);
    }
    collected.push(obj);

    if (obj.type === "commit") {
      const parsed = parseCommitObject(obj.content);
      if (parsed.tree && !visited.has(parsed.tree)) {
        visited.add(parsed.tree);
        queue.push(parsed.tree);
      }
      for (const parent of parsed.parents) {
        if (!visited.has(parent)) {
          visited.add(parent);
          queue.push(parent);
        }
      }
    } else if (obj.type === "tree") {
      for (const entry of parseTreeObject(obj.content)) {
        if (entry.mode === GITLINK_MODE) continue;
        if (!visited.has(entry.oid)) {
          visited.add(entry.oid);
          queue.push(entry.oid);
        }
      }
    } else if (obj.type === "tag") {
      const parsed = parseTagObject(obj.content);
      if (parsed.object && !visited.has(parsed.object)) {
        visited.add(parsed.object);
        queue.push(parsed.object);
      }
    }
  }

  return collected;
}

/**
 * Walk the Git object graph from `roots` and return all reachable OIDs without accumulating
 * object payloads in memory or reading leaf blobs referenced by trees.
 */
export async function collectReachableOids(
  store: GitObjectReader,
  roots: readonly string[],
  options: CollectReachableOidsOptions = {},
): Promise<Set<string>> {
  const maxObjects = options.maxObjects ?? DEFAULT_MAX_REACHABLE_OBJECTS;
  const targets = options.stopWhenFound ? new Set(options.stopWhenFound) : null;
  const visited = new Set<string>();
  const queue: string[] = [];

  const markVisited = (oid: string, enqueue: boolean): boolean => {
    if (!visited.has(oid)) {
      if (visited.size + 1 > maxObjects) {
        throw new Error(`Git reachability walk exceeded maximum limit of ${maxObjects} objects.`);
      }
      visited.add(oid);
      if (enqueue) queue.push(oid);
    }
    if (targets) {
      targets.delete(oid);
      if (targets.size === 0) return true;
    }
    return false;
  };

  for (const oid of roots) {
    if (markVisited(oid, true)) return visited;
  }

  let head = 0;
  while (head < queue.length) {
    const oid = queue[head++]!;
    const obj = await store.readObject(oid);
    if (!obj) continue;

    if (obj.type === "commit") {
      const parsed = parseCommitObject(obj.content);
      if (parsed.tree && markVisited(parsed.tree, true)) return visited;
      for (const parent of parsed.parents) {
        if (markVisited(parent, true)) return visited;
      }
    } else if (obj.type === "tree") {
      for (const entry of parseTreeObject(obj.content)) {
        if (entry.mode === GITLINK_MODE) continue;
        const isSubtree = isTreeMode(entry.mode);
        if (markVisited(entry.oid, isSubtree)) return visited;
      }
    } else if (obj.type === "tag") {
      const parsed = parseTagObject(obj.content);
      if (parsed.object && markVisited(parsed.object, true)) return visited;
    }
  }

  return visited;
}
