import { isGitProtocolV2, readRefs, readTagChain } from "./advertisement.ts";
import { GitProtocolError } from "./errors.ts";
import { collectReachableObjects, collectReachableOids } from "./graph.ts";
import { isValidOid, type GitObject } from "./objects.ts";
import { buildPackfile } from "./pack.ts";
import { concatBytes, decodePktLines, DELIM_PKT, encodePktLine, encodeSideband, FLUSH_PKT } from "./pkt-line.ts";
import type { GitRepoStore } from "./repo-store.ts";
import { emptyShallowRequest, planShallow, readShallowLine, type ShallowPlan, type ShallowRequest } from "./shallow.ts";

/**
 * `git-upload-pack` (`git clone`, `fetch`, `pull`): wire protocol v2 (`ls-refs=unborn`,
 * `fetch=shallow wait-for-done`), and v0 for clients that do not ask for it.
 */

/** Handle `POST /git-upload-pack`. */
export async function handleGitUploadPack(
  store: GitRepoStore,
  requestBody: Uint8Array,
  options: { gitProtocol?: string | null } = {},
): Promise<{ contentType: string; body: Uint8Array }> {
  const answer = isGitProtocolV2(options.gitProtocol) ? answerV2 : answerV0;
  return { contentType: "application/x-git-upload-pack-result", body: await answer(store, requestBody) };
}

/** What a client wants and already has, however its protocol version spells it. */
interface FetchRequest {
  wants: string[];
  haves: string[];
  shallow: ShallowRequest;
  includeTag: boolean;
  /** The client has said all it has, and expects the pack. */
  done: boolean;
}

function emptyFetchRequest(): FetchRequest {
  return { wants: [], haves: [], shallow: emptyShallowRequest(), includeTag: false, done: false };
}

function readFetchLine(request: FetchRequest, line: string): void {
  if (readShallowLine(request.shallow, line)) return;
  if (line.startsWith("want ")) request.wants.push(readOid(line.slice(5)));
  else if (line.startsWith("have ")) request.haves.push(readOid(line.slice(5)));
  else if (line === "include-tag") request.includeTag = true;
  else if (line === "done") request.done = true;
}

function readOid(text: string): string {
  const oid = text.trim();
  if (!isValidOid(oid)) throw new GitProtocolError(`Invalid object ID '${oid.slice(0, 80)}' in git-upload-pack request.`);
  return oid;
}

async function answerV2(store: GitRepoStore, requestBody: Uint8Array): Promise<Uint8Array> {
  let command: string | null = null;
  let inArgs = false;
  const args: string[] = [];
  for (const line of decodePktLines(requestBody).lines) {
    if (line.kind === "flush") break;
    if (line.kind === "delim") {
      inArgs = true;
      continue;
    }
    const text = line.text.replace(/\n$/, "");
    if (inArgs) args.push(text);
    else if (text.startsWith("command=")) command = text.slice("command=".length);
  }

  switch (command) {
    case null:
      return FLUSH_PKT;
    case "ls-refs":
      return listRefs(store, args);
    case "fetch":
      return fetchV2(store, args);
    default:
      throw new GitProtocolError(`Unsupported Git protocol v2 command '${command.slice(0, 80)}'.`);
  }
}

async function listRefs(store: GitRepoStore, args: readonly string[]): Promise<Uint8Array> {
  const prefixes = args.filter((arg) => arg.startsWith("ref-prefix ")).map((arg) => arg.slice("ref-prefix ".length));
  const isWanted = (name: string) => prefixes.length === 0 || prefixes.some((prefix) => name.startsWith(prefix));

  const { headRef, head, refs } = await readRefs(store, { peel: args.includes("peel") });
  const symref = args.includes("symrefs") ? ` symref-target:${headRef}` : "";
  const lines = refs
    .filter((ref) => isWanted(ref.name))
    .map((ref) => `${ref.oid} ${ref.name}${ref.peeled ? ` peeled:${ref.peeled}` : ""}`);
  if (isWanted("HEAD")) {
    if (head) lines.unshift(`${head.oid} HEAD${symref}`);
    else if (args.includes("unborn")) lines.unshift(`unborn HEAD${symref}`);
  }
  return concatBytes([...lines.map((line) => encodePktLine(`${line}\n`)), FLUSH_PKT]);
}

async function fetchV2(store: GitRepoStore, args: readonly string[]): Promise<Uint8Array> {
  const request = emptyFetchRequest();
  for (const arg of args) readFetchLine(request, arg);
  if (request.wants.length === 0) return FLUSH_PKT;
  await assertWantsReachableFromRefs(store, request.wants);

  const common = await commonObjects(store, request.haves);
  if (!request.done) {
    const acks = common.length > 0 ? common.map((oid) => `ACK ${oid}\n`) : ["NAK\n"];
    return concatBytes([encodePktLine("acknowledgments\n"), ...acks.map(encodePktLine), FLUSH_PKT]);
  }
  // Per gitprotocol-v2: when the client sends `done`, omit `acknowledgments` and emit `packfile`.
  const plan = await planShallow(store, request.shallow, request.wants);
  const pack = await buildFetchPack(store, request, common, plan);
  const shallowInfo =
    plan.moves || plan.before.size > 0 ? [encodePktLine("shallow-info\n"), ...encodeShallowLines(plan), DELIM_PKT] : [];
  return concatBytes([...shallowInfo, encodePktLine("packfile\n"), encodeSideband(1, pack), FLUSH_PKT]);
}

async function answerV0(store: GitRepoStore, requestBody: Uint8Array): Promise<Uint8Array> {
  const request = emptyFetchRequest();
  const capabilities = new Set<string>();
  const { lines } = decodePktLines(requestBody);
  for (const line of lines) {
    if (line.kind !== "data") continue;
    const text = line.text.replace(/\n$/, "");
    // The first `want` also names the capabilities the client chose.
    const [, want, chosen] = /^(want \S+) (.*)$/s.exec(text) ?? [];
    for (const capability of chosen?.split(" ") ?? []) capabilities.add(capability);
    readFetchLine(request, want ?? text);
  }
  request.includeTag = capabilities.has("include-tag");
  request.shallow.relative = capabilities.has("deepen-relative");
  if (request.wants.length === 0) return FLUSH_PKT;
  await assertWantsReachableFromRefs(store, request.wants);

  const [common, plan] = await Promise.all([
    commonObjects(store, request.haves),
    planShallow(store, request.shallow, request.wants),
  ]);
  // A client that moves its boundary is told where to in every round, and at first asks only that.
  const boundary = plan.moves ? concatBytes([...encodeShallowLines(plan), FLUSH_PKT]) : new Uint8Array(0);
  const isNegotiating = lines.slice(lines.findIndex((line) => line.kind === "flush") + 1).some((line) => line.kind === "data");
  if (!isNegotiating) return boundary;
  const head = concatBytes([boundary, encodePktLine(common.length > 0 ? `ACK ${common[0]}\n` : "NAK\n")]);
  if (!request.done) return head;

  const pack = await buildFetchPack(store, request, common, plan);
  if (capabilities.has("side-band-64k")) return concatBytes([head, encodeSideband(1, pack), FLUSH_PKT]);
  if (capabilities.has("side-band")) return concatBytes([head, encodeSideband(1, pack, 999), FLUSH_PKT]);
  return concatBytes([head, pack]);
}

function encodeShallowLines({ shallow, unshallow }: ShallowPlan): Uint8Array[] {
  return [...shallow.map((oid) => `shallow ${oid}\n`), ...unshallow.map((oid) => `unshallow ${oid}\n`)].map(encodePktLine);
}

/**
 * Enforce advertised-ref reachability: every requested `want` OID must be either directly equal
 * to a current ref tip or reachable from at least one current ref in `store.listRefs()`.
 */
async function assertWantsReachableFromRefs(store: GitRepoStore, wants: readonly string[]): Promise<void> {
  const refOids = new Set((await store.listRefs()).map((ref) => ref.oid));
  const unverified = new Set(wants.filter((oid) => !refOids.has(oid)));
  if (unverified.size === 0) return;

  const reachable =
    refOids.size > 0 ? await collectReachableOids(store, [...refOids], { stopWhenFound: unverified }) : new Set<string>();
  for (const oid of unverified) {
    if (!reachable.has(oid)) {
      throw new GitProtocolError(`Git upload-pack rejected unreachable want '${oid}': not reachable from any advertised ref.`);
    }
  }
}

/** Those of the client's objects that the repository has too. */
async function commonObjects(store: GitRepoStore, haves: readonly string[]): Promise<string[]> {
  const types = await Promise.all(haves.map((oid) => store.objectType(oid)));
  return haves.filter((_, i) => types[i] !== null);
}

/** A pack of everything the wanted objects lead to that the common ones do not, up to the client's boundary. */
async function buildFetchPack(
  store: GitRepoStore,
  request: FetchRequest,
  common: readonly string[],
  { before, after, uncovered }: ShallowPlan,
): Promise<Uint8Array> {
  const known = common.length > 0 ? await collectReachableOids(store, common, { boundary: before }) : new Set<string>();
  const objects = await collectReachableObjects(store, [...request.wants, ...uncovered], known, { boundary: after });
  const tags = request.includeTag ? await collectTagsOf(store, objects, known) : [];
  return buildPackfile([...objects, ...tags]);
}

/** The annotated tags of objects being sent, so that the client need not come back for them. */
async function collectTagsOf(
  store: GitRepoStore,
  objects: readonly GitObject[],
  known: ReadonlySet<string>,
): Promise<GitObject[]> {
  const sent = new Set(objects.map((object) => object.oid));
  const refs = await store.listRefs();
  const chains = await Promise.all(refs.map((ref) => readTagChain(store, ref.oid)));
  const tags = new Map<string, GitObject>();
  for (const chain of chains) {
    if (!chain || !sent.has(chain.target)) continue;
    for (const tag of chain.tags) if (!sent.has(tag.oid) && !known.has(tag.oid)) tags.set(tag.oid, tag);
  }
  return [...tags.values()];
}
