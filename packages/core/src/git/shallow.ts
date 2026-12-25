import { GitProtocolError } from "./errors.ts";
import { DEFAULT_MAX_REACHABLE_OBJECTS } from "./graph.ts";
import { readCommit } from "./history.ts";
import { isValidOid } from "./objects.ts";
import type { GitRepoStore } from "./repo-store.ts";

/**
 * Shallow clones: histories cut off at some commits, the client's *boundary*, which it has without
 * their parents (`git clone --depth`, `--shallow-since`, `--shallow-exclude`). A fetch says where
 * its boundary is and may ask to move it (`--deepen`, `--unshallow`); the answer says where to.
 */

/** The shallow part of a fetch request, however its protocol version spells it. */
export interface ShallowRequest {
  /** The client's boundary. */
  boundary: string[];
  /** Keep this many commits from every tip, or with `relative`, this many more than now. */
  depth: number | null;
  relative: boolean;
  /** Keep commits from this time on, in seconds since 1970. */
  since: number | null;
  /** Keep only commits that none of these refs lead to. */
  not: string[];
}

export function emptyShallowRequest(): ShallowRequest {
  return { boundary: [], depth: null, relative: false, since: null, not: [] };
}

/** The depth `git fetch --unshallow` asks for. */
const INFINITE_DEPTH = 0x7fffffff;

/** Read one line of a fetch request if it is about shallowness, and say whether it was. */
export function readShallowLine(request: ShallowRequest, line: string): boolean {
  if (line === "deepen-relative") {
    request.relative = true;
    return true;
  }
  const [, keyword, argument = ""] = /^(shallow|deepen|deepen-since|deepen-not) (.*)$/s.exec(line) ?? [];
  switch (keyword) {
    case "shallow":
      if (!isValidOid(argument)) throw invalid(line);
      request.boundary.push(argument);
      return true;
    case "deepen":
      request.depth = readPositiveInteger(line, argument);
      return true;
    case "deepen-since":
      request.since = readPositiveInteger(line, argument);
      return true;
    case "deepen-not":
      request.not.push(argument);
      return true;
    default:
      return false;
  }
}

function readPositiveInteger(line: string, text: string): number {
  const value = /^\d+$/.test(text) ? Number(text) : 0;
  if (value <= 0) throw invalid(line);
  return value;
}

function invalid(line: string): GitProtocolError {
  return new GitProtocolError(`Invalid shallow request line '${line.slice(0, 120)}'.`);
}

/** Where a fetch leaves the client's boundary, and what that means for the objects it needs. */
export interface ShallowPlan {
  /** The client asked to move its boundary, and so expects to be told, even if nothing moves. */
  moves: boolean;
  /** Commits the client is to take as boundary from now on, and those it no longer is to. */
  shallow: string[];
  unshallow: string[];
  /** The boundary before the fetch, of commits stored here: what the client has ends there. */
  before: ReadonlySet<string>;
  /** The boundary after it: what the client gets ends there. */
  after: ReadonlySet<string>;
  /** What the client lacks behind the commits it no longer is to take as boundary. */
  uncovered: string[];
}

/** Work out where the boundary goes when a client fetches `wants`. */
export async function planShallow(
  store: GitRepoStore,
  request: ShallowRequest,
  wants: readonly string[],
): Promise<ShallowPlan> {
  const before = await storedBoundary(store, request.boundary);
  const cut = await cutHistory(store, request, wants, before);
  if (!cut) {
    return { moves: false, shallow: [], unshallow: [], before, after: before, uncovered: [] };
  }

  const shallow = [...cut.boundary].filter((oid) => !before.has(oid));
  const unshallow = [...before].filter((oid) => cut.isInside(oid));
  const commits = await Promise.all(unshallow.map((oid) => readCommit(store, oid)));
  const after = new Set([...before, ...shallow]);
  for (const oid of unshallow) after.delete(oid);
  return {
    moves: true,
    shallow,
    unshallow,
    before,
    after,
    uncovered: commits.flatMap((commit) => commit?.parents ?? []),
  };
}

/** The client's boundary, without commits it has from elsewhere. */
async function storedBoundary(store: GitRepoStore, oids: readonly string[]): Promise<Set<string>> {
  const types = await Promise.all(oids.map((oid) => store.objectType(oid)));
  const other = types.findIndex((type) => type !== null && type !== "commit");
  if (other !== -1) throw new GitProtocolError(`Invalid shallow object '${oids[other]}': it is a ${types[other]}, not a commit.`);
  return new Set(oids.filter((_, i) => types[i] !== null));
}

/** A history cut short. */
interface Cut {
  /** The last commits kept. */
  boundary: ReadonlySet<string>;
  /** Whether a commit is kept, and its parents too. */
  isInside(oid: string): boolean;
}

/** Cut the history of `wants` as the request asks, or not at all if it does not. */
async function cutHistory(
  store: GitRepoStore,
  { depth, relative, since, not }: ShallowRequest,
  wants: readonly string[],
  before: ReadonlySet<string>,
): Promise<Cut | null> {
  if (depth === null) {
    return since === null && not.length === 0 ? null : cutBySelection(store, wants, since ?? 0, not);
  }
  if (since !== null || not.length > 0) {
    throw new GitProtocolError("'deepen' cannot be used together with 'deepen-since' or 'deepen-not'.");
  }
  if (depth >= INFINITE_DEPTH) return { boundary: new Set(), isInside: () => true };
  if (!relative) return cutAtDepth(store, wants, depth);
  const current = await depthOfNearest(store, wants, before);
  // A history that is not cut off has nothing left to add.
  return current === null ? { boundary: new Set(), isInside: () => false } : cutAtDepth(store, wants, current + depth);
}

/** Keep the commits at most `depth` from the nearest of `tips`, which are at depth 1. */
async function cutAtDepth(store: GitRepoStore, tips: readonly string[], depth: number): Promise<Cut> {
  const boundary = new Set<string>();
  const inside = new Set<string>();
  for await (const commit of walkBreadthFirst(store, tips, (commit) => commit.depth < depth)) {
    (commit.depth < depth ? inside : boundary).add(commit.oid);
  }
  return { boundary, isInside: (oid) => inside.has(oid) };
}

/** Keep the commits made at `since` or later that none of the refs `not` lead to. */
async function cutBySelection(
  store: GitRepoStore,
  wants: readonly string[],
  since: number,
  not: readonly string[],
): Promise<Cut> {
  const excluded = new Set<string>();
  for await (const commit of walkBreadthFirst(store, await resolveRefs(store, not))) excluded.add(commit.oid);

  const isKept = (commit: WalkedCommit) => commit.time >= since && !excluded.has(commit.oid);
  const kept = new Map<string, WalkedCommit>();
  for await (const commit of walkBreadthFirst(store, wants, isKept)) {
    if (isKept(commit)) kept.set(commit.oid, commit);
  }
  if (kept.size === 0) throw new GitProtocolError("No commits selected for shallow request: every one is older or excluded.");

  const boundary = new Set<string>();
  for (const { oid, parents } of kept.values()) {
    if (parents.some((parent) => !kept.has(parent))) boundary.add(oid);
  }
  return { boundary, isInside: (oid) => kept.has(oid) && !boundary.has(oid) };
}

/** Where a short ref name may be found, as `git rev-parse` looks for it. */
const REF_NAME_RULES = ["", "refs/", "refs/tags/", "refs/heads/", "refs/remotes/"];

async function resolveRefs(store: GitRepoStore, names: readonly string[]): Promise<string[]> {
  if (names.length === 0) return [];
  const [refs, head] = await Promise.all([store.listRefs(), store.getHead()]);
  const oids = new Map(refs.map((ref) => [ref.name, ref.oid]));
  const headOid = oids.get(head);
  if (headOid) oids.set("HEAD", headOid);
  return names.map((name) => {
    const found = REF_NAME_RULES.flatMap((prefix) => oids.get(`${prefix}${name}`) ?? []);
    if (found.length !== 1) {
      throw new GitProtocolError(`'deepen-not ${name.slice(0, 120)}' names ${found.length === 0 ? "no ref" : "more than one ref"}.`);
    }
    return found[0]!;
  });
}

/** The depth of whichever of `commits` is nearest to `tips`, or `null` if they lead to none. */
async function depthOfNearest(
  store: GitRepoStore,
  tips: readonly string[],
  commits: ReadonlySet<string>,
): Promise<number | null> {
  if (commits.size === 0) return null;
  for await (const { oid, depth } of walkBreadthFirst(store, tips)) if (commits.has(oid)) return depth;
  return null;
}

interface WalkedCommit {
  oid: string;
  parents: readonly string[];
  /** When it was committed, in seconds since 1970. */
  time: number;
  /** How many commits the shortest way here from a tip has, both included. */
  depth: number;
}

/**
 * The commits `tips` lead to, nearest first, going past those `follow` allows. Tips may be tags;
 * those of anything but a commit lead to none.
 */
async function* walkBreadthFirst(
  store: GitRepoStore,
  tips: readonly string[],
  follow: (commit: WalkedCommit) => boolean = () => true,
): AsyncGenerator<WalkedCommit> {
  const seen = new Set<string>();
  let level: readonly string[] = tips;
  for (let depth = 1; level.length > 0; depth++) {
    const next: string[] = [];
    for (const oid of level) {
      const details = await readCommit(store, oid);
      if (!details || seen.has(details.oid)) continue;
      seen.add(details.oid);
      if (seen.size > DEFAULT_MAX_REACHABLE_OBJECTS) {
        throw new Error(`Git history walk exceeded maximum limit of ${DEFAULT_MAX_REACHABLE_OBJECTS} commits.`);
      }
      const { date } = details.committer;
      const commit = { oid: details.oid, parents: details.parents, time: date ? Date.parse(date) / 1000 : 0, depth };
      yield commit;
      if (follow(commit)) next.push(...commit.parents.filter((parent) => !seen.has(parent)));
    }
    level = [...new Set(next)];
  }
}
