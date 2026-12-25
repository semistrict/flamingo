import { isTreeMode, parseTreeObject, type GitObjectReader, type ParsedTreeEntry } from "./objects.ts";

/** Reading trees by path, and comparing two of them. */

async function readTree(store: GitObjectReader, oid: string | null): Promise<ParsedTreeEntry[]> {
  const object = oid === null ? null : await store.readObject(oid);
  return object?.type === "tree" ? parseTreeObject(object.content) : [];
}

/** The entry at `path` (`"site/index.html"`) under a root tree, or `null` when there is none. */
export async function findTreeEntry(
  store: GitObjectReader,
  rootTreeOid: string,
  path: string,
): Promise<ParsedTreeEntry | null> {
  let entry: ParsedTreeEntry | null = null;
  for (const segment of path.split("/").filter(Boolean)) {
    if (entry && !isTreeMode(entry.mode)) return null;
    const entries = await readTree(store, entry ? entry.oid : rootTreeOid);
    entry = entries.find((e) => e.name === segment) ?? null;
    if (!entry) return null;
  }
  return entry;
}

/** What a file was, or became: its blob and mode. */
export type GitFileVersion = Pick<ParsedTreeEntry, "mode" | "oid">;

/** A file that differs between two trees; `before` or `after` is `null` where it does not exist. */
export interface GitTreeChange {
  path: string;
  before: GitFileVersion | null;
  after: GitFileVersion | null;
}

/**
 * The files that differ between two root trees (`null`: the empty tree), sorted by path. Reads only
 * the directories that differ. Stops after `maxChanges` files, with `truncated` set.
 */
export async function diffTrees(
  store: GitObjectReader,
  beforeTreeOid: string | null,
  afterTreeOid: string | null,
  { maxChanges }: { maxChanges: number },
): Promise<{ changes: GitTreeChange[]; truncated: boolean }> {
  const changes: GitTreeChange[] = [];

  /** Returns false once there are more changes than asked for. */
  const compare = async (beforeOid: string | null, afterOid: string | null, prefix: string): Promise<boolean> => {
    const [before, after] = await Promise.all([readTree(store, beforeOid), readTree(store, afterOid)]);
    const beforeByName = new Map(before.map((entry) => [entry.name, entry]));
    const afterByName = new Map(after.map((entry) => [entry.name, entry]));
    const names = [...new Set([...beforeByName.keys(), ...afterByName.keys()])].sort();

    for (const name of names) {
      const old = beforeByName.get(name) ?? null;
      const now = afterByName.get(name) ?? null;
      if (old && now && old.oid === now.oid && old.mode === now.mode) continue;

      const path = `${prefix}${name}`;
      const oldTree = old && isTreeMode(old.mode) ? old.oid : null;
      const newTree = now && isTreeMode(now.mode) ? now.oid : null;
      const oldFile = old && oldTree === null ? { mode: old.mode, oid: old.oid } : null;
      const newFile = now && newTree === null ? { mode: now.mode, oid: now.oid } : null;
      // A file replaced by a directory of the same name (or the reverse) is both kinds of change.
      if (oldFile || newFile) {
        if (changes.length === maxChanges) return false;
        changes.push({ path, before: oldFile, after: newFile });
      }
      if ((oldTree !== null || newTree !== null) && !(await compare(oldTree, newTree, `${path}/`))) return false;
    }
    return true;
  };

  const complete = await compare(beforeTreeOid, afterTreeOid, "");
  return { changes, truncated: !complete };
}
