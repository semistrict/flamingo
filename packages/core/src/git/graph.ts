import { objectLinks, type GitObject, type GitObjectLink, type GitObjectReader } from "./objects.ts";

/** Walks over the graph of commits, trees, blobs and tags. */

export const DEFAULT_MAX_REACHABLE_OBJECTS = 50_000;
export const DEFAULT_MAX_REACHABLE_BYTES = 128 * 1024 * 1024;

export interface CollectReachableOptions {
  /** Maximum number of objects to collect (default: 50,000). */
  maxObjects?: number;
  /** Maximum total bytes across collected objects (default: 128 MiB). */
  maxBytes?: number;
  /** Commits to stop at: their trees are collected, but not their parents. */
  boundary?: ReadonlySet<string>;
}

export interface CollectReachableOidsOptions {
  /** Maximum number of reachable objects to visit (default: 50,000). */
  maxObjects?: number;
  /** Optional target OIDs; traversal stops early as soon as all targets are found. */
  stopWhenFound?: ReadonlySet<string>;
  /** Commits to stop at: their trees are visited, but not their parents. */
  boundary?: ReadonlySet<string>;
}

/** What an object leads to, except for the parents of a commit in `boundary`. */
function linksWithin(object: GitObject, boundary: ReadonlySet<string> | undefined): GitObjectLink[] {
  const links = objectLinks(object);
  return object.type === "commit" && boundary?.has(object.oid) ? links.filter((link) => link.type !== "commit") : links;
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

    for (const link of linksWithin(obj, options.boundary)) {
      if (!visited.has(link.oid)) {
        visited.add(link.oid);
        queue.push(link.oid);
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

    for (const link of linksWithin(obj, options.boundary)) {
      if (markVisited(link.oid, link.type !== "blob")) return visited;
    }
  }

  return visited;
}
