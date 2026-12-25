import { isValidRefName } from "./objects.ts";
import { ZERO_OID } from "./pkt-line.ts";
import type { GitRef, GitRefUpdateCommand, GitRefUpdateResult } from "./repo-store.ts";

/** Refs by name, knowing which names are taken as directories of others (`refs/heads/a` by `refs/heads/a/b`). */
class RefNames {
  readonly #oids = new Map<string, string>();
  readonly #directories = new Map<string, number>();

  constructor(refs: readonly GitRef[]) {
    for (const ref of refs) this.set(ref.name, ref.oid);
  }

  /** The ref's object, or `ZERO_OID` if there is no such ref. */
  get(name: string): string {
    return this.#oids.get(name) ?? ZERO_OID;
  }

  /** Point a ref at `oid`; `ZERO_OID` deletes it. */
  set(name: string, oid: string): void {
    const existed = this.#oids.has(name);
    const exists = oid !== ZERO_OID;
    if (exists) this.#oids.set(name, oid);
    else this.#oids.delete(name);
    if (existed === exists) return;
    for (const directory of directoriesOf(name)) {
      this.#directories.set(directory, (this.#directories.get(directory) ?? 0) + (exists ? 1 : -1));
    }
  }

  /** Whether an existing ref is a directory of `name`, or `name` a directory of an existing ref. */
  isBlocked(name: string): boolean {
    return (this.#directories.get(name) ?? 0) > 0 || directoriesOf(name).some((directory) => this.#oids.has(directory));
  }
}

function directoriesOf(refName: string): string[] {
  const segments = refName.split("/");
  return segments.slice(1).map((_, i) => segments.slice(0, i + 1).join("/"));
}

/**
 * Decide each ref update against the refs as they are: in order, by compare-and-swap on `oldOid`
 * (`ZERO_OID`: the ref must not exist yet; as `newOid`, it is deleted). With `atomic`, one refused
 * update refuses them all. Nothing is written: a store applies what is `ok` in the same transaction.
 */
export function planRefUpdates(
  refs: readonly GitRef[],
  commands: readonly GitRefUpdateCommand[],
  options: { atomic?: boolean } = {},
): GitRefUpdateResult[] {
  const names = new RefNames(refs);
  const updates = new Map<string, number>();
  for (const { refName } of commands) updates.set(refName, (updates.get(refName) ?? 0) + 1);

  const refusalOf = ({ refName, oldOid }: GitRefUpdateCommand): string | null => {
    if (!isValidRefName(refName)) return "invalid ref name";
    if (updates.get(refName)! > 1) return "multiple updates for one ref are not allowed";
    if (names.get(refName) !== oldOid) return "stale ref (non-fast-forward; run git pull --rebase)";
    // As files in directories, which is how clones keep them, `a` and `a/b` cannot both be refs.
    if (oldOid === ZERO_OID && names.isBlocked(refName)) return "conflicts with an existing ref above or below it";
    return null;
  };

  const refusals = commands.map((command) => {
    const refusal = refusalOf(command);
    if (refusal === null) names.set(command.refName, command.newOid);
    return refusal;
  });
  const refuseAll = Boolean(options.atomic) && refusals.some((refusal) => refusal !== null);
  return commands.map(({ refName }, i) => {
    const error = refusals[i] ?? (refuseAll ? ATOMIC_PUSH_FAILED : null);
    return error === null ? { refName, ok: true } : { refName, ok: false, error };
  });
}

/** Why an update that was fine itself is refused along with another of its atomic push. */
export const ATOMIC_PUSH_FAILED = "atomic push failed";
