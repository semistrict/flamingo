import { parseTagObject, type GitObject, type GitObjectType } from "./objects.ts";
import { concatBytes, encodePktLine, FLUSH_PKT, ZERO_OID } from "./pkt-line.ts";
import type { GitRef, GitRepoStore } from "./repo-store.ts";

/** What a server says before anything is asked of it: its capabilities and refs. */

export type GitService = "git-upload-pack" | "git-receive-pack";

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
      encodePktLine("fetch=shallow wait-for-done\n"),
      encodePktLine("object-format=sha1\n"),
      FLUSH_PKT,
    ]);
    return { contentType, body };
  }

  const { headRef, head, refs } = await readRefs(store, { peel: service === "git-upload-pack" });
  const capabilities =
    service === "git-upload-pack"
      ? [
          "side-band-64k",
          "side-band",
          "ofs-delta",
          "no-progress",
          "include-tag",
          "shallow",
          "deepen-since",
          "deepen-not",
          "deepen-relative",
          `symref=HEAD:${headRef}`,
          "object-format=sha1",
          AGENT_CAP,
        ]
      : ["report-status", "delete-refs", "side-band-64k", "ofs-delta", "atomic", "object-format=sha1", AGENT_CAP];

  const advertised = [
    ...(service === "git-upload-pack" && head ? [`${head.oid} HEAD`] : []),
    ...refs.flatMap((ref) => [
      `${ref.oid} ${ref.name}`,
      // The object a tag stands for, by which a fetch knows which tags belong to what it gets.
      ...(ref.peeled ? [`${ref.peeled} ${ref.name}^{}`] : []),
    ]),
  ];
  const [first = `${ZERO_OID} capabilities^{}`, ...others] = advertised;
  const body = concatBytes([
    encodePktLine(`# service=${service}\n`),
    FLUSH_PKT,
    encodePktLine(`${first}\0${capabilities.join(" ")}\n`),
    ...others.map((line) => encodePktLine(`${line}\n`)),
    FLUSH_PKT,
  ]);
  return { contentType, body };
}

export interface AdvertisedRef extends GitRef {
  /** What an annotated tag stands for in the end, however many tags of tags it goes through. */
  peeled: string | null;
}

/** The repository's refs in order, and the one HEAD stands for (`null` before its first commit). */
export async function readRefs(
  store: GitRepoStore,
  options: { peel: boolean },
): Promise<{ headRef: string; head: GitRef | null; refs: AdvertisedRef[] }> {
  const [headRef, stored] = await Promise.all([store.getHead(), store.listRefs()]);
  const sorted = [...stored].sort((a, b) => Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)));
  const refs = await Promise.all(
    sorted.map(async (ref) => ({
      ...ref,
      peeled: options.peel ? ((await readTagChain(store, ref.oid))?.target ?? null) : null,
    })),
  );
  return { headRef, head: refs.find((ref) => ref.name === headRef) ?? null, refs };
}

const MAX_TAG_CHAIN = 16;

/** The annotated tags from `oid` to an object that is not a tag, or `null` if `oid` is no tag. */
export async function readTagChain(
  store: Pick<GitRepoStore, "readObject" | "objectType">,
  oid: string,
): Promise<{ tags: GitObject[]; target: string } | null> {
  const tags: GitObject[] = [];
  let current = oid;
  let type: GitObjectType | null = await store.objectType(current);
  while (type === "tag" && tags.length < MAX_TAG_CHAIN) {
    const tag = await store.readObject(current);
    const target = tag && parseTagObject(tag.content).object;
    if (!target) return null;
    tags.push(tag);
    current = target;
    type = await store.objectType(current);
  }
  return tags.length > 0 && type !== null && type !== "tag" ? { tags, target: current } : null;
}
