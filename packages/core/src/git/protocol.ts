import {
  isValidOid,
  isValidRefName,
  parseCommitObject,
  parseTagObject,
  parseTreeObject,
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

/** Walk the object graph starting from `roots`, skipping any OID in `exclude`. */
async function collectReachableObjects(
  store: GitRepoStore,
  roots: readonly string[],
  exclude: ReadonlySet<string>,
): Promise<GitObject[]> {
  const visited = new Set<string>(exclude);
  const queue: string[] = [];
  const collected: GitObject[] = [];

  for (const oid of roots) {
    if (!visited.has(oid)) {
      visited.add(oid);
      queue.push(oid);
    }
  }

  while (queue.length > 0) {
    const oid = queue.shift()!;
    const obj = await store.readObject(oid);
    if (!obj) continue;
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
  const knownOids = new Set<string>();
  if (commonOids.length === 0) return { commonOids, knownOids };

  const objs = await collectReachableObjects(store, commonOids, knownOids);
  for (const o of objs) knownOids.add(o.oid);
  return { commonOids, knownOids };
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

/** Handle `POST /git-receive-pack` (`git push`). */
export async function handleGitReceivePack(
  store: GitRepoStore,
  requestBody: Uint8Array,
  packOptions?: Omit<ParsePackfileOptions, "resolveExternalBase">,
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

  if (remainder.byteLength > 0) {
    try {
      const objects = await parsePackfile(remainder, {
        ...packOptions,
        resolveExternalBase: (oid) => store.readObject(oid),
      });
      await store.putObjects(objects);
      for (const obj of objects) pushedOids.add(obj.oid);
    } catch (err) {
      unpackError = err instanceof Error ? err.message : String(err);
    }
  }

  const results: GitRefUpdateResult[] = [];
  const validCommands: GitRefUpdateCommand[] = [];
  let precheckFailed = false;

  if (unpackError) {
    for (const cmd of commands) {
      results.push({ refName: cmd.refName, ok: false, error: "unpacker error" });
    }
  } else {
    for (const cmd of commands) {
      if (!isValidRefName(cmd.refName)) {
        results.push({ refName: cmd.refName, ok: false, error: "invalid ref name" });
        precheckFailed = true;
        continue;
      }
      if (cmd.newOid !== ZERO_OID && !pushedOids.has(cmd.newOid) && !(await store.hasObject(cmd.newOid))) {
        results.push({ refName: cmd.refName, ok: false, error: `missing object ${cmd.newOid}` });
        precheckFailed = true;
        continue;
      }
      validCommands.push(cmd);
    }

    if (atomic && precheckFailed) {
      for (const cmd of validCommands) {
        results.push({ refName: cmd.refName, ok: false, error: "atomic push failed" });
      }
    } else if (validCommands.length > 0) {
      const applied = await store.applyRefUpdates(validCommands, { atomic });
      results.push(...applied);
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

  while (queue.length > 0 && visited.size <= maxCommits) {
    const current = queue.shift()!;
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
