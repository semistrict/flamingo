import { GitProtocolError } from "./errors.ts";
import { isValidOid, isWellFormedObject, objectLinks, type GitObject, type GitObjectType } from "./objects.ts";
import { parsePackfile, type ParsePackfileOptions } from "./pack.ts";
import { concatBytes, decodePktLines, encodePktLine, encodeSideband, FLUSH_PKT, ZERO_OID } from "./pkt-line.ts";
import { ATOMIC_PUSH_FAILED, planRefUpdates } from "./ref-updates.ts";
import type { GitRefUpdateCommand, GitRefUpdateResult, GitRepoStore } from "./repo-store.ts";

/** `git-receive-pack` (`git push`): `report-status`, `delete-refs`, `side-band-64k`, `ofs-delta`, `atomic`. */

export interface GitReceivePackOptions extends Omit<ParsePackfileOptions, "resolveExternalBase"> {
  /**
   * Optional pre-receive validation hook invoked after packfile objects are stored and before
   * `store.applyRefUpdates` advances refs. Return the refusals by ref name to reject specific ref
   * updates cleanly (`ng <ref> <reason>`) without modifying `_git_refs`.
   */
  validateRefUpdates?: (
    commands: readonly GitRefUpdateCommand[],
    options: { atomic: boolean },
  ) => Promise<ReadonlyMap<string, GitRefRefusal> | void>;
}

/** Why a ref does not move. */
export interface GitRefRefusal {
  /** For the ref's status, which is one line. */
  reason: string;
  /** All there is to say, when that is more than fits there: the pusher sees each as a `remote:` line. */
  lines?: readonly string[];
}

/** Handle `POST /git-receive-pack`. */
export async function handleGitReceivePack(
  store: GitRepoStore,
  requestBody: Uint8Array,
  options: GitReceivePackOptions = {},
): Promise<{
  contentType: string;
  body: Uint8Array;
  updatedRefs: GitRefUpdateCommand[];
  results: GitRefUpdateResult[];
}> {
  const request = parsePushRequest(requestBody);
  const push = new PendingPush(request.commands, request.capabilities.has("atomic"));
  const unpackError = await receive(store, request, push, options);

  const results = push.results();
  const report = concatBytes([
    encodePktLine(`unpack ${unpackError ?? "ok"}\n`),
    ...results.map((r) => encodePktLine(r.ok ? `ok ${r.refName}\n` : `ng ${r.refName} ${r.error}\n`)),
    FLUSH_PKT,
  ]);
  return {
    contentType: "application/x-git-receive-pack-result",
    body: encodeReport(report, push.lines, request.capabilities),
    updatedRefs: [...push.open],
    results,
  };
}

/** Without a side band there is no place for `lines`, and the report has only what fits a status. */
function encodeReport(report: Uint8Array, lines: readonly string[], capabilities: ReadonlySet<string>): Uint8Array {
  const reported = capabilities.has("report-status") ? report : new Uint8Array(0);
  if (!capabilities.has("side-band-64k")) return reported;
  if (reported.byteLength === 0 && lines.length === 0) return reported;
  const progress = new TextEncoder().encode(lines.map((line) => `${line}\n`).join(""));
  return concatBytes([encodeSideband(2, progress), encodeSideband(1, reported), FLUSH_PKT]);
}

/** The updates of one push, and why those that failed did. */
class PendingPush {
  readonly atomic: boolean;
  readonly #commands: readonly GitRefUpdateCommand[];
  readonly #refusals = new Map<string, string>();
  /** What the pusher is told besides each ref's status. */
  readonly lines: string[] = [];

  constructor(commands: readonly GitRefUpdateCommand[], atomic: boolean) {
    this.#commands = commands;
    this.atomic = atomic;
  }

  /** The updates that nothing has refused so far: none, once an atomic push has lost one. */
  get open(): readonly GitRefUpdateCommand[] {
    if (this.atomic && this.#refusals.size > 0) return [];
    return this.#commands.filter((command) => !this.#refusals.has(command.refName));
  }

  refuse(refName: string, reason: string, lines: readonly string[] = []): void {
    if (this.#refusals.has(refName)) return;
    this.#refusals.set(refName, toStatusText(reason));
    this.lines.push(...lines.map(toProgressLine));
  }

  refuseAll(reason: string): void {
    for (const { refName } of this.#commands) this.refuse(refName, reason);
  }

  refuseFailed(results: readonly GitRefUpdateResult[]): void {
    for (const result of results) if (!result.ok) this.refuse(result.refName, result.error ?? "rejected");
  }

  results(): GitRefUpdateResult[] {
    const lost = this.atomic && this.#refusals.size > 0 ? ATOMIC_PUSH_FAILED : undefined;
    return this.#commands.map(({ refName }) => {
      const error = this.#refusals.get(refName) ?? lost;
      return error === undefined ? { refName, ok: true } : { refName, ok: false, error };
    });
  }
}

/** Take the push's objects and move its refs, as far as each may. Returns why the pack was unusable, if it was. */
async function receive(
  store: GitRepoStore,
  request: PushRequest,
  push: PendingPush,
  options: GitReceivePackOptions,
): Promise<string | null> {
  const failUnpack = (err: unknown): string => {
    push.refuseAll("unpacker error");
    return toStatusText(err instanceof Error ? err.message : String(err));
  };

  // What cannot succeed whatever the pack holds is refused before the pack is even read.
  push.refuseFailed(planRefUpdates(await store.listRefs(), request.commands, { atomic: push.atomic }));
  if (push.open.length === 0) return null;

  let pushed: ReadonlyMap<string, GitObject>;
  try {
    const { validateRefUpdates: _, ...limits } = options;
    const objects =
      request.pack.byteLength > 0
        ? await parsePackfile(request.pack, { ...limits, resolveExternalBase: (oid) => store.readObject(oid) })
        : [];
    pushed = new Map(objects.map((object) => [object.oid, object]));
  } catch (err) {
    return failUnpack(err);
  }

  const collected = new Map<string, readonly GitObject[]>();
  for (const { refName, newOid } of push.open) {
    if (newOid === ZERO_OID) continue;
    try {
      collected.set(refName, await collectPushedObjects(store, pushed, newOid, refName, request.shallow));
    } catch (err) {
      if (!(err instanceof GitProtocolError)) throw err;
      push.refuse(refName, err.message);
    }
  }

  // Only what the refs lead to is kept, so everything stored has all its links stored too.
  const needed = new Set(push.open.flatMap(({ refName }) => collected.get(refName) ?? []));
  if (needed.size > 0) {
    try {
      await store.putObjects([...needed]);
    } catch (err) {
      return failUnpack(err);
    }
  }

  if (options.validateRefUpdates && push.open.length > 0) {
    try {
      const refusals = await options.validateRefUpdates(push.open, { atomic: push.atomic });
      for (const [refName, { reason, lines }] of refusals ?? []) push.refuse(refName, reason, lines);
    } catch (err) {
      push.refuseAll(err instanceof Error ? err.message : String(err));
    }
  }
  if (push.open.length > 0) {
    push.refuseFailed(await store.applyRefUpdates(push.open, { atomic: push.atomic }));
  }
  return null;
}

/**
 * The pushed objects that `root` leads to, having checked that whatever they lead to outside of the
 * push is stored: a ref to an incomplete history would break every clone from then on.
 */
async function collectPushedObjects(
  store: GitRepoStore,
  pushed: ReadonlyMap<string, GitObject>,
  root: string,
  refName: string,
  shallow: ReadonlySet<string>,
): Promise<GitObject[]> {
  const typeOf = async (oid: string): Promise<GitObjectType | null> => pushed.get(oid)?.type ?? store.objectType(oid);

  const rootType = await typeOf(root);
  if (rootType === null) throw new GitProtocolError(`missing necessary objects (${root})`);
  if (rootType !== "commit" && refName.startsWith("refs/heads/")) {
    throw new GitProtocolError(`a branch must point to a commit, not a ${rootType}`);
  }

  const visited = new Set([root]);
  const queue = [root];
  const objects: GitObject[] = [];
  for (let oid = queue.pop(); oid !== undefined; oid = queue.pop()) {
    const object = pushed.get(oid);
    if (!object) continue; // Stored, and so with all it leads to.
    if (!isWellFormedObject(object)) throw new GitProtocolError(`malformed ${object.type} object ${oid}`);
    objects.push(object);
    for (const link of objectLinks(object)) {
      const type = await typeOf(link.oid);
      if (type === null) {
        throw new GitProtocolError(
          object.type === "commit" && link.type === "commit" && shallow.has(oid)
            ? "shallow update not allowed (run git fetch --unshallow, then push again)"
            : `missing necessary objects (${link.oid})`,
        );
      }
      if (link.type !== null && type !== link.type) {
        throw new GitProtocolError(`${object.type} ${oid} needs ${link.oid} to be a ${link.type}, but it is a ${type}`);
      }
      if (!visited.has(link.oid)) {
        visited.add(link.oid);
        queue.push(link.oid);
      }
    }
  }
  return objects;
}

interface PushRequest {
  commands: GitRefUpdateCommand[];
  capabilities: ReadonlySet<string>;
  /** The commits a shallow clone has without their parents. */
  shallow: ReadonlySet<string>;
  pack: Uint8Array;
}

/** The refs a `git-receive-pack` request updates, in order. */
export function readPushedRefNames(requestBody: Uint8Array): string[] {
  return parsePushRequest(requestBody).commands.map(({ refName }) => refName);
}

/** Longer names than any ref may have are not worth an answer that names them. */
const MAX_COMMAND_BYTES = 4096;

function parsePushRequest(requestBody: Uint8Array): PushRequest {
  const { lines, remainder } = decodePktLines(requestBody, { stopAtFirstFlush: true });
  const commands: GitRefUpdateCommand[] = [];
  const capabilities = new Set<string>();
  const shallow = new Set<string>();

  for (const line of lines) {
    if (line.kind !== "data") continue;
    const [text = "", ...chosen] = line.text.replace(/\n$/, "").split("\0");
    for (const capability of chosen.join(" ").split(" ")) capabilities.add(capability);
    if (text.startsWith("shallow ")) {
      shallow.add(text.slice("shallow ".length));
      continue;
    }
    // A name may hold any character, so only the two spaces in front of it separate anything.
    const [, oldOid = "", newOid = "", refName = ""] = /^(\S+) (\S+) (.+)$/s.exec(text) ?? [];
    if (!isValidOid(oldOid) || !isValidOid(newOid) || text.length > MAX_COMMAND_BYTES) {
      throw new GitProtocolError(`Malformed git-receive-pack command line: '${text.slice(0, 200)}'.`);
    }
    commands.push({ oldOid, newOid, refName });
  }
  return { commands, capabilities, shallow, pack: remainder };
}

/** A reason as it fits on one line of the status report. */
function toStatusText(message: string): string {
  return message.replace(/\s+/g, " ").trim().slice(0, 1000) || "rejected";
}

const MAX_PROGRESS_LINE = 2000;

/**
 * One line of the pusher's terminal. Control characters are left out: some of them, such as those
 * of a file's name or its text, would let what is pushed write anywhere on the screen.
 */
function toProgressLine(line: string): string {
  return line.replace(/\s+/g, " ").replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trimEnd().slice(0, MAX_PROGRESS_LINE);
}
