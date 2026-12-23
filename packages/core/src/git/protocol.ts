import {
  collectReachableObjects,
  collectReachableOids,
  isValidOid,
  isValidRefName,
  parseCommitObject,
  parseTagObject,
  type GitObject,
} from "./objects.ts";
import { buildPackfile, parsePackfile, type ParsePackfileOptions } from "./pack.ts";
import {
  concatBytes,
  decodePktLines,
  encodePktLine,
  encodeSideband,
  FLUSH_PKT,
  ZERO_OID,
} from "./pkt-line.ts";

/**
 * Runtime-agnostic Git Smart HTTP protocol handlers implementing:
 *  - Modern Git Wire Protocol v2 for `git-upload-pack` (`ls-refs=unborn`, `fetch=wait-for-done`,
 *    `object-format=sha1`) with automatic v1 fallback when `Git-Protocol: version=2` is absent
 *  - Modern `git-receive-pack` (`report-status`, `delete-refs`, `side-band-64k`, `ofs-delta`, `atomic`)
 *
 * Operates against a narrow {@link GitRepoStore} seam so Cloudflare Workers, self-hosted `workerd`,
 * and the pure-Node `@flamingo/emulator` share 100% identical Git protocol code.
 */

export type GitService = "git-upload-pack" | "git-receive-pack";

export interface GitRef {
  name: string;
  oid: string;
}

export interface GitRefUpdateCommand {
  oldOid: string;
  newOid: string;
  refName: string;
}

export interface GitRefUpdateResult {
  refName: string;
  ok: boolean;
  error?: string;
}

export interface GitRepoStore {
  /** Symbolic HEAD target ref (e.g. `"refs/heads/main"`). */
  getHead(): Promise<string>;
  /** All stored refs (e.g. `refs/heads/*`, `refs/tags/*`). */
  listRefs(): Promise<GitRef[]>;
  /** Read a stored Git object by 40-char SHA-1 OID, or `null` if absent. */
  readObject(oid: string): Promise<GitObject | null>;
  /** Check whether an object exists without reading its full content. */
  hasObject(oid: string): Promise<boolean>;
  /** Persist parsed Git objects (idempotent by OID). */
  putObjects(objects: readonly GitObject[]): Promise<void>;
  /**
   * Apply ref updates using compare-and-swap on `oldOid` (`ZERO_OID` means ref must not exist;
   * `newOid === ZERO_OID` deletes the ref). When `options.atomic` is true, all updates succeed
   * or all fail together.
   */
  applyRefUpdates(
    commands: readonly GitRefUpdateCommand[],
    options?: { atomic?: boolean },
  ): Promise<GitRefUpdateResult[]>;
}

const AGENT_CAP = "agent=flamingo/1";

/** Detect whether the client requested Git wire protocol version 2 via `Git-Protocol` header. */
export function isGitProtocolV2(gitProtocolHeader: string | null | undefined): boolean {
  if (!gitProtocolHeader) return false;
  return gitProtocolHeader
    .split(":")
    .map((part) => part.trim())
    .includes("version=2");
}

/** Handle `GET /info/refs?service=git-upload-pack|git-receive-pack`. */
export async function handleGitInfoRefs(
  store: GitRepoStore,
  service: GitService,
  options: { gitProtocol?: string | null } = {},
): Promise<{ contentType: string; body: Uint8Array }> {
  const contentType = `application/x-${service}-advertisement`;

  // Modern Git Protocol v2 for upload-pack (`remote-curl.c`: starts directly with `version 2\n`).
  if (service === "git-upload-pack" && isGitProtocolV2(options.gitProtocol)) {
    const body = concatBytes([
      encodePktLine("version 2\n"),
      encodePktLine(`${AGENT_CAP}\n`),
      encodePktLine("ls-refs=unborn\n"),
      encodePktLine("fetch=wait-for-done\n"),
      encodePktLine("object-format=sha1\n"),
      FLUSH_PKT,
    ]);
    return { contentType, body };
  }

  const [headRef, rawRefs] = await Promise.all([store.getHead(), store.listRefs()]);
  const refs = [...rawRefs].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  const caps =
    service === "git-upload-pack"
      ? [
          "side-band-64k",
          "side-band",
          "ofs-delta",
          "no-progress",
          "include-tag",
          `symref=HEAD:${headRef}`,
          "object-format=sha1",
          AGENT_CAP,
        ]
      : ["report-status", "delete-refs", "side-band-64k", "ofs-delta", "atomic", "object-format=sha1", AGENT_CAP];
  const capStr = caps.join(" ");

  const chunks: Uint8Array[] = [encodePktLine(`# service=${service}\n`), FLUSH_PKT];

  if (refs.length === 0) {
    chunks.push(encodePktLine(`${ZERO_OID} capabilities^{}\0${capStr}\n`));
  } else {
    let firstEmitted = false;
    const headTarget = refs.find((r) => r.name === headRef);
    if (service === "git-upload-pack" && headTarget) {
      chunks.push(encodePktLine(`${headTarget.oid} HEAD\0${capStr}\n`));
      firstEmitted = true;
    }
    for (const ref of refs) {
      if (!firstEmitted) {
        chunks.push(encodePktLine(`${ref.oid} ${ref.name}\0${capStr}\n`));
        firstEmitted = true;
      } else {
        chunks.push(encodePktLine(`${ref.oid} ${ref.name}\n`));
      }
    }
  }

  chunks.push(FLUSH_PKT);
  return { contentType, body: concatBytes(chunks) };
}

/** Collect all OIDs reachable from `haves` that exist in `store` so we avoid re-sending them. */
async function collectKnownHaveClosure(
  store: GitRepoStore,
  haves: readonly string[],
): Promise<{ commonOids: string[]; knownOids: Set<string> }> {
  const commonOids: string[] = [];
  for (const oid of haves) {
    if (await store.hasObject(oid)) {
      commonOids.push(oid);
    }
  }
  if (commonOids.length === 0) return { commonOids, knownOids: new Set() };
  const knownOids = await collectReachableOids(store, commonOids);
  return { commonOids, knownOids };
}

/**
 * Enforce advertised-ref reachability: every requested `want` OID must be either directly equal
 * to a current ref tip or reachable from at least one current ref in `store.listRefs()`.
 */
async function assertWantsReachableFromRefs(
  store: GitRepoStore,
  wants: readonly string[],
): Promise<void> {
  if (wants.length === 0) return;
  const refs = await store.listRefs();
  const refOids = new Set(refs.map((r) => r.oid));
  const unverified = new Set<string>();
  for (const oid of wants) {
    if (!refOids.has(oid)) unverified.add(oid);
  }
  if (unverified.size === 0) return;

  if (refOids.size === 0) {
    const first = [...unverified][0]!;
    throw new Error(`Git upload-pack rejected unreachable want '${first}': repository has no advertised refs.`);
  }

  const reachable = await collectReachableOids(store, [...refOids], {
    stopWhenFound: unverified,
  });
  for (const oid of unverified) {
    if (!reachable.has(oid)) {
      throw new Error(`Git upload-pack rejected unreachable want '${oid}': not reachable from any advertised ref.`);
    }
  }
}

async function peelTagOid(store: GitRepoStore, oid: string): Promise<string | null> {
  const obj = await store.readObject(oid);
  if (!obj || obj.type !== "tag") return null;
  let current: GitObject | null = obj;
  for (let depth = 0; depth < 16 && current && current.type === "tag"; depth++) {
    const target = parseTagObject(current.content).object;
    if (!target) return null;
    const next = await store.readObject(target);
    if (!next) return target;
    if (next.type !== "tag") return next.oid;
    current = next;
  }
  return null;
}

async function handleUploadPackV2(store: GitRepoStore, requestBody: Uint8Array): Promise<Uint8Array> {
  const { lines } = decodePktLines(requestBody);
  let command: string | null = null;
  let inArgs = false;
  const args: string[] = [];

  for (const line of lines) {
    if (line.kind === "flush") break;
    if (line.kind === "delim") {
      inArgs = true;
      continue;
    }
    const text = line.text.replace(/\r?\n$/, "");
    if (!inArgs) {
      if (text.startsWith("command=")) {
        command = text.slice("command=".length).trim();
      }
    } else {
      args.push(text);
    }
  }

  if (!command) return FLUSH_PKT;

  if (command === "ls-refs") {
    const symrefs = args.includes("symrefs");
    const peel = args.includes("peel");
    const unborn = args.includes("unborn");
    const prefixes = args
      .filter((a) => a.startsWith("ref-prefix "))
      .map((a) => a.slice("ref-prefix ".length));

    const matchesPrefix = (refName: string): boolean =>
      prefixes.length === 0 || prefixes.some((p) => refName.startsWith(p));

    const [headRef, rawRefs] = await Promise.all([store.getHead(), store.listRefs()]);
    const refs = [...rawRefs].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const headTarget = refs.find((r) => r.name === headRef);
    const out: Uint8Array[] = [];

    if (matchesPrefix("HEAD")) {
      if (headTarget) {
        const attrs = symrefs ? ` symref-target:${headRef}` : "";
        out.push(encodePktLine(`${headTarget.oid} HEAD${attrs}\n`));
      } else if (unborn) {
        const attrs = symrefs ? ` symref-target:${headRef}` : "";
        out.push(encodePktLine(`unborn HEAD${attrs}\n`));
      }
    }

    for (const ref of refs) {
      if (!matchesPrefix(ref.name)) continue;
      let attrs = "";
      if (peel && ref.name.startsWith("refs/tags/")) {
        const peeled = await peelTagOid(store, ref.oid);
        if (peeled) attrs += ` peeled:${peeled}`;
      }
      out.push(encodePktLine(`${ref.oid} ${ref.name}${attrs}\n`));
    }

    out.push(FLUSH_PKT);
    return concatBytes(out);
  }

  if (command === "fetch") {
    const wants: string[] = [];
    const haves: string[] = [];
    let done = false;

    for (const arg of args) {
      if (arg.startsWith("want ")) {
        const oid = arg.slice(5).trim();
        if (isValidOid(oid)) wants.push(oid);
      } else if (arg.startsWith("have ")) {
        const oid = arg.slice(5).trim();
        if (isValidOid(oid)) haves.push(oid);
      } else if (arg === "done") {
        done = true;
      }
    }

    if (wants.length === 0) return FLUSH_PKT;

    await assertWantsReachableFromRefs(store, wants);

    const { commonOids, knownOids } = await collectKnownHaveClosure(store, haves);
    if (!done) {
      const acks: Uint8Array[] = [encodePktLine("acknowledgments\n")];
      if (commonOids.length === 0) {
        acks.push(encodePktLine("NAK\n"));
      } else {
        for (const oid of commonOids) acks.push(encodePktLine(`ACK ${oid}\n`));
      }
      acks.push(FLUSH_PKT);
      return concatBytes(acks);
    }

    // Per gitprotocol-v2: when the client sends `done`, omit `acknowledgments` and emit `packfile`.
    const objects = await collectReachableObjects(store, wants, knownOids);
    const pack = buildPackfile(objects);
    return concatBytes([encodePktLine("packfile\n"), encodeSideband(1, pack), FLUSH_PKT]);
  }

  throw new Error(`Unsupported Git protocol v2 command '${command}'.`);
}

/** Handle `POST /git-upload-pack` (`git clone` / `git fetch` / `git pull`). */
export async function handleGitUploadPack(
  store: GitRepoStore,
  requestBody: Uint8Array,
  options: { gitProtocol?: string | null } = {},
): Promise<{ contentType: string; body: Uint8Array }> {
  const contentType = "application/x-git-upload-pack-result";
  if (isGitProtocolV2(options.gitProtocol)) {
    return { contentType, body: await handleUploadPackV2(store, requestBody) };
  }

  const { lines } = decodePktLines(requestBody);
  const wants: string[] = [];
  const haves: string[] = [];
  const caps = new Set<string>();
  let done = false;

  for (const line of lines) {
    if (line.kind !== "data") continue;
    const text = line.text.replace(/\r?\n$/, "");
    if (text.startsWith("want ")) {
      const parts = text.slice(5).trim().split(/\s+/);
      const oid = parts[0];
      if (oid && isValidOid(oid)) wants.push(oid);
      for (let i = 1; i < parts.length; i++) {
        if (parts[i]) caps.add(parts[i]!);
      }
    } else if (text.startsWith("have ")) {
      const oid = text.slice(5).trim();
      if (isValidOid(oid)) haves.push(oid);
    } else if (text === "done") {
      done = true;
    }
  }

  if (wants.length === 0) {
    return { contentType, body: FLUSH_PKT };
  }

  await assertWantsReachableFromRefs(store, wants);

  const { commonOids, knownOids } = await collectKnownHaveClosure(store, haves);
  const commonOid = commonOids[0] ?? null;
  if (!done) {
    const ackLine = commonOid ? encodePktLine(`ACK ${commonOid}\n`) : encodePktLine("NAK\n");
    return { contentType, body: ackLine };
  }

  const objects = await collectReachableObjects(store, wants, knownOids);
  const pack = buildPackfile(objects);
  const nakOrAck = commonOid ? encodePktLine(`ACK ${commonOid}\n`) : encodePktLine("NAK\n");

  const useSideband = caps.has("side-band-64k") || caps.has("side-band");
  const maxChunk = caps.has("side-band-64k") ? 65515 : 999;

  if (useSideband) {
    return {
      contentType,
      body: concatBytes([nakOrAck, encodeSideband(1, pack, maxChunk), FLUSH_PKT]),
    };
  }
  return {
    contentType,
    body: concatBytes([nakOrAck, pack]),
  };
}

export interface GitReceivePackOptions extends Omit<ParsePackfileOptions, "resolveExternalBase"> {
  /**
   * Optional pre-receive validation hook invoked after packfile objects are stored and before
   * `store.applyRefUpdates` advances refs. Return a map of `refName -> errorMessage` to reject
   * specific ref updates cleanly (`ng <ref> <message>`) without modifying `_git_refs`.
   */
  validateRefUpdates?: (
    commands: readonly GitRefUpdateCommand[],
    options: { atomic: boolean },
  ) => Promise<ReadonlyMap<string, string> | void>;
}

/** Handle `POST /git-receive-pack` (`git push`). */
export async function handleGitReceivePack(
  store: GitRepoStore,
  requestBody: Uint8Array,
  packOptions?: GitReceivePackOptions,
): Promise<{
  contentType: string;
  body: Uint8Array;
  updatedRefs: GitRefUpdateCommand[];
  results: GitRefUpdateResult[];
}> {
  const { lines, remainder } = decodePktLines(requestBody, { stopAtFirstFlush: true });
  const commands: GitRefUpdateCommand[] = [];
  const caps = new Set<string>();

  for (const line of lines) {
    if (line.kind !== "data") continue;
    const raw = line.text.replace(/\r?\n$/, "");
    const nulIdx = raw.indexOf("\0");
    const cmdPart = nulIdx === -1 ? raw : raw.slice(0, nulIdx);
    if (nulIdx !== -1) {
      for (const cap of raw.slice(nulIdx + 1).trim().split(/\s+/)) {
        if (cap) caps.add(cap);
      }
    }
    const parts = cmdPart.trim().split(/\s+/);
    if (parts.length !== 3) {
      throw new Error(`Malformed git-receive-pack command line: '${cmdPart}'.`);
    }
    const [oldOid, newOid, refName] = parts as [string, string, string];
    if (!isValidOid(oldOid) || !isValidOid(newOid)) {
      throw new Error(`Invalid object ID in git-receive-pack command for '${refName}'.`);
    }
    commands.push({ oldOid, newOid, refName });
  }

  const atomic = caps.has("atomic");
  let unpackError: string | null = null;
  const pushedOids = new Set<string>();

  const existingRefs = await store.listRefs();
  const currentRefMap = new Map(existingRefs.map((r) => [r.name, r.oid]));
  const precheckErrors = new Map<number, string>();
  for (let i = 0; i < commands.length; i++) {
    const cmd = commands[i]!;
    if (!isValidRefName(cmd.refName)) {
      precheckErrors.set(i, "invalid ref name");
      continue;
    }
    const current = currentRefMap.get(cmd.refName) ?? ZERO_OID;
    if (current !== cmd.oldOid) {
      precheckErrors.set(
        i,
        atomic
          ? "atomic push failed (stale ref; run git pull --rebase)"
          : "stale ref (non-fast-forward; run git pull --rebase)",
      );
    }
  }

  const shouldRejectBeforePersist =
    commands.length === 0 ||
    (atomic && precheckErrors.size > 0) ||
    precheckErrors.size === commands.length;

  let parsedObjects: GitObject[] = [];
  if (!shouldRejectBeforePersist && remainder.byteLength > 0) {
    try {
      parsedObjects = await parsePackfile(remainder, {
        ...packOptions,
        resolveExternalBase: (oid) => store.readObject(oid),
      });
      for (const obj of parsedObjects) pushedOids.add(obj.oid);
    } catch (err) {
      unpackError = err instanceof Error ? err.message : String(err);
    }
  }

  const results: GitRefUpdateResult[] = [];
  const validCommands: GitRefUpdateCommand[] = [];

  if (unpackError) {
    for (const cmd of commands) {
      results.push({ refName: cmd.refName, ok: false, error: "unpacker error" });
    }
  } else if (shouldRejectBeforePersist) {
    for (let i = 0; i < commands.length; i++) {
      const cmd = commands[i]!;
      const err = precheckErrors.get(i) ?? "atomic push failed";
      results.push({ refName: cmd.refName, ok: false, error: err });
    }
  } else {
    let anyFailed = precheckErrors.size > 0;
    const missingErrors = new Map<number, string>();
    for (let i = 0; i < commands.length; i++) {
      if (precheckErrors.has(i)) continue;
      const cmd = commands[i]!;
      if (cmd.newOid !== ZERO_OID && !pushedOids.has(cmd.newOid) && !(await store.hasObject(cmd.newOid))) {
        missingErrors.set(i, `missing object ${cmd.newOid}`);
        anyFailed = true;
        continue;
      }
      validCommands.push(cmd);
    }

    if (atomic && anyFailed) {
      for (let i = 0; i < commands.length; i++) {
        const cmd = commands[i]!;
        const err = precheckErrors.get(i) ?? missingErrors.get(i) ?? "atomic push failed";
        results.push({ refName: cmd.refName, ok: false, error: err });
      }
      validCommands.length = 0;
    } else if (validCommands.length === 0) {
      for (let i = 0; i < commands.length; i++) {
        const cmd = commands[i]!;
        const err = precheckErrors.get(i) ?? missingErrors.get(i) ?? "rejected";
        results.push({ refName: cmd.refName, ok: false, error: err });
      }
    } else {
      if (parsedObjects.length > 0) {
        try {
          await store.putObjects(parsedObjects);
        } catch (err) {
          unpackError = err instanceof Error ? err.message : String(err);
        }
      }

      if (unpackError) {
        for (const cmd of commands) {
          results.push({ refName: cmd.refName, ok: false, error: "unpacker error" });
        }
        validCommands.length = 0;
      } else {
        for (let i = 0; i < commands.length; i++) {
          const err = precheckErrors.get(i) ?? missingErrors.get(i);
          if (err) {
            results.push({ refName: commands[i]!.refName, ok: false, error: err });
          }
        }
        let validationErrors: ReadonlyMap<string, string> | undefined;
        if (packOptions?.validateRefUpdates && validCommands.length > 0) {
          try {
            validationErrors = (await packOptions.validateRefUpdates(validCommands, { atomic })) ?? undefined;
          } catch (err) {
            const msg = sanitizeGitStatusError(err instanceof Error ? err.message : String(err));
            validationErrors = new Map(validCommands.map((c) => [c.refName, msg]));
          }
        }
        if (validationErrors && validationErrors.size > 0) {
          if (atomic) {
            for (const cmd of validCommands) {
              const reason = validationErrors.get(cmd.refName) ?? "atomic push failed (rejected by validation)";
              results.push({ refName: cmd.refName, ok: false, error: sanitizeGitStatusError(reason) });
            }
            validCommands.length = 0;
          } else {
            const acceptedCommands: GitRefUpdateCommand[] = [];
            for (const cmd of validCommands) {
              const reason = validationErrors.get(cmd.refName);
              if (reason) {
                results.push({ refName: cmd.refName, ok: false, error: sanitizeGitStatusError(reason) });
              } else {
                acceptedCommands.push(cmd);
              }
            }
            validCommands.length = 0;
            validCommands.push(...acceptedCommands);
          }
        }
        if (validCommands.length > 0) {
          const applied = await store.applyRefUpdates(validCommands, { atomic });
          results.push(...applied);
        }
      }
    }
  }

  const okSet = new Set(results.filter((r) => r.ok).map((r) => r.refName));
  const updatedRefs = validCommands.filter((c) => okSet.has(c.refName));

  const statusChunks: Uint8Array[] = [
    encodePktLine(unpackError ? `unpack ${unpackError}\n` : "unpack ok\n"),
    ...results.map((r) => encodePktLine(r.ok ? `ok ${r.refName}\n` : `ng ${r.refName} ${r.error ?? "rejected"}\n`)),
    FLUSH_PKT,
  ];
  const statusPayload = concatBytes(statusChunks);

  const useSideband = caps.has("side-band-64k") || caps.has("side-band");
  const body = useSideband
    ? concatBytes([encodeSideband(1, statusPayload), FLUSH_PKT])
    : statusPayload;

  return {
    contentType: "application/x-git-receive-pack-result",
    body,
    updatedRefs,
    results,
  };
}

function sanitizeGitStatusError(message: string): string {
  const singleLine = message.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
  return singleLine.slice(0, 500) || "rejected";
}

/**
 * Returns true if `ancestorOid` is equal to or reachable along parent links from `descendantOid`.
 * Used to guard against deploying stale commits that do not include the currently deployed commit.
 */
export async function isCommitAncestor(
  store: Pick<GitRepoStore, "readObject">,
  ancestorOid: string,
  descendantOid: string,
  maxCommits = 4096,
): Promise<boolean> {
  if (ancestorOid === descendantOid) return true;
  if (!isValidOid(ancestorOid) || !isValidOid(descendantOid)) return false;

  const visited = new Set<string>([descendantOid]);
  const queue: string[] = [descendantOid];

  let head = 0;
  while (head < queue.length && visited.size <= maxCommits) {
    const current = queue[head++]!;
    const obj = await store.readObject(current);
    if (!obj || obj.type !== "commit") continue;
    const { parents } = parseCommitObject(obj.content);
    for (const parent of parents) {
      if (parent === ancestorOid) return true;
      if (!visited.has(parent)) {
        visited.add(parent);
        queue.push(parent);
      }
    }
  }
  return false;
}
