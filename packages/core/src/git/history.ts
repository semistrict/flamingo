import {
  isValidOid,
  parseCommitObject,
  parseTagObject,
  type GitObject,
  type GitObjectReader,
} from "./objects.ts";

/** Commit history: who wrote a commit and why, and walks along parent links. */

const decoder = new TextDecoder();

/** Who made (or applied) a commit, and when. */
export interface GitSignature {
  name: string;
  email: string;
  /** ISO 8601 in UTC, or `null` when the commit's timestamp is malformed. */
  date: string | null;
}

export interface GitCommitDetails {
  oid: string;
  tree: string | null;
  parents: string[];
  author: GitSignature;
  committer: GitSignature;
  /** The whole message; its first line is the subject. */
  message: string;
}

const UNKNOWN_SIGNATURE: GitSignature = { name: "", email: "", date: null };

/** Parse `Name <email> <unix seconds> <timezone>`. */
function parseSignature(raw: string): GitSignature {
  const match = /^(.*?)\s*<([^>]*)>(?:\s+(-?\d+))?/.exec(raw);
  if (!match) return { ...UNKNOWN_SIGNATURE, name: raw.trim() };
  const date = match[3] === undefined ? null : new Date(Number(match[3]) * 1000);
  return {
    name: match[1]!.trim(),
    email: match[2]!.trim(),
    date: date && !Number.isNaN(date.getTime()) ? date.toISOString() : null,
  };
}

/** Everything a commit object says about itself. */
export function parseCommitDetails(commit: Pick<GitObject, "oid" | "content">): GitCommitDetails {
  const text = decoder.decode(commit.content);
  const headerEnd = text.indexOf("\n\n");
  const headers = headerEnd === -1 ? text : text.slice(0, headerEnd);
  let author = UNKNOWN_SIGNATURE;
  let committer = UNKNOWN_SIGNATURE;
  for (const line of headers.split("\n")) {
    if (line.startsWith("author ")) author = parseSignature(line.slice(7));
    else if (line.startsWith("committer ")) committer = parseSignature(line.slice(10));
  }
  return {
    oid: commit.oid,
    ...parseCommitObject(commit.content),
    author,
    committer,
    message: headerEnd === -1 ? "" : text.slice(headerEnd + 2).trimEnd(),
  };
}

const MAX_TAG_DEPTH = 16;

/** The commit `oid` names, following annotated tags; `null` when it names no stored commit. */
export async function readCommit(store: GitObjectReader, oid: string): Promise<GitCommitDetails | null> {
  let current: string | null = oid;
  for (let depth = 0; depth < MAX_TAG_DEPTH && current; depth++) {
    const object = await store.readObject(current);
    if (object?.type === "commit") return parseCommitDetails(object);
    current = object?.type === "tag" ? parseTagObject(object.content).object : null;
  }
  return null;
}

/**
 * Commits reachable from `rootOid`, newest first by commit date, as `git log` lists them.
 * Parents that are not stored (a shallow push) end their line of history.
 */
export async function* walkHistory(store: GitObjectReader, rootOid: string): AsyncGenerator<GitCommitDetails> {
  const seen = new Set<string>([rootOid]);
  /** Commits found but not listed yet, oldest first. */
  const frontier: Array<{ commit: GitCommitDetails; time: number }> = [];

  const enqueue = async (oid: string): Promise<void> => {
    const object = await store.readObject(oid);
    if (object?.type !== "commit") return;
    const commit = parseCommitDetails(object);
    const time = commit.committer.date ? Date.parse(commit.committer.date) : 0;
    // Before every commit as old or newer: of equal dates, the first one found is listed first.
    let index = frontier.findIndex((other) => other.time >= time);
    if (index === -1) index = frontier.length;
    frontier.splice(index, 0, { commit, time });
  };

  await enqueue(rootOid);
  for (let next = frontier.pop(); next; next = frontier.pop()) {
    yield next.commit;
    for (const parent of next.commit.parents) {
      if (seen.has(parent)) continue;
      seen.add(parent);
      await enqueue(parent);
    }
  }
}

/** Whether `oid` is one of the commits `rootOids`, or reachable from them along parent links. */
export async function isCommitReachable(
  store: GitObjectReader,
  rootOids: readonly string[],
  oid: string,
  maxCommits: number,
): Promise<boolean> {
  if (rootOids.includes(oid)) return true;
  if (!isValidOid(oid)) return false;

  const visited = new Set<string>(rootOids.filter(isValidOid));
  const queue = [...visited];
  for (let head = 0; head < queue.length && visited.size <= maxCommits; head++) {
    const object = await store.readObject(queue[head]!);
    if (object?.type !== "commit") continue;
    for (const parent of parseCommitObject(object.content).parents) {
      if (parent === oid) return true;
      if (!visited.has(parent)) {
        visited.add(parent);
        queue.push(parent);
      }
    }
  }
  return false;
}

/**
 * Returns true if `ancestorOid` is equal to or reachable along parent links from `descendantOid`.
 * Used to guard against deploying stale commits that do not include the currently deployed commit.
 */
export function isCommitAncestor(
  store: GitObjectReader,
  ancestorOid: string,
  descendantOid: string,
  maxCommits = 4096,
): Promise<boolean> {
  return isCommitReachable(store, [descendantOid], ancestorOid, maxCommits);
}
