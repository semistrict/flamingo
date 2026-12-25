import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { git, runGit } from "./git.ts";

/** A file in a commit: its mode (`100644`, `100755`, `120000`, `160000`), path and content (or gitlink commit). */
export interface FileChange {
  mode?: string;
  path: string;
  /** `null` deletes the path. */
  content: string | Uint8Array | null;
}

export interface CommitInput {
  ref: string;
  /** Commit-ishes: the first parent, then any merged ones. None starts a new root. */
  parents?: readonly string[];
  message: string;
  files?: readonly FileChange[];
  /** When it was committed, in seconds since 1970. */
  time?: number;
}

export const START_TIME = 1_700_000_000;

/** Write one commit straight into `repo`'s object store, without a work tree, and return its ID. */
export async function commit(repo: string, input: CommitInput): Promise<string> {
  const parts: Uint8Array[] = [];
  const text = (value: string) => parts.push(Buffer.from(value, "utf8"));
  const data = (value: string | Uint8Array) => {
    const bytes = typeof value === "string" ? Buffer.from(value, "utf8") : value;
    text(`data ${bytes.byteLength}\n`);
    parts.push(bytes);
    text("\n");
  };

  const [first, ...merged] = input.parents ?? [];
  if (!first) text(`reset ${input.ref}\n\n`);
  text(`commit ${input.ref}\ncommitter Compat Test <compat@example.test> ${input.time ?? START_TIME} +0000\n`);
  data(input.message);
  if (first) text(`from ${first}^0\n`);
  for (const parent of merged) text(`merge ${parent}^0\n`);
  for (const { mode = "100644", path, content } of input.files ?? []) {
    const quoted = JSON.stringify(path);
    if (content === null) text(`D ${quoted}\n`);
    else if (mode === "160000") text(`M ${mode} ${String(content)} ${quoted}\n`);
    else {
      text(`M ${mode} inline ${quoted}\n`);
      data(content);
    }
  }
  await git(repo, ["fast-import", "--quiet", "--force"], { input: Buffer.concat(parts) });
  return git(repo, ["rev-parse", input.ref]);
}

/** Bytes that look random (so do not compress) but are the same for the same seed. */
export function noise(size: number, seed: number): Uint8Array {
  const out = new Uint8Array(size);
  let state = (seed * 2654435761 + 1) >>> 0;
  for (let i = 0; i < size; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    out[i] = state >>> 24;
  }
  return out;
}

/** Text in which an edit of one line leaves the rest alone, so Git stores versions as deltas. */
export function lines(count: number, edited = -1): string {
  return Array.from({ length: count }, (_, i) => `line ${i}: ${i === edited ? "edited" : "the same as before"}\n`).join("");
}

async function writeObject(repo: string, type: string, content: string | Uint8Array): Promise<string> {
  return git(repo, ["hash-object", "-w", "-t", type, "--stdin"], { input: content });
}

/**
 * A repository with one of everything Git can store and a site's repository may hold: every file
 * mode, odd names, sizes around zlib's and Flamingo's buffer boundaries, merges, signed commits,
 * other text encodings, and tags of every kind of object.
 */
export async function createKitchenSink(repo: string): Promise<void> {
  const main = "refs/heads/main";
  const root = await commit(repo, {
    ref: main,
    message: "root\n",
    files: [
      { path: "README.md", content: "# Kitchen sink\n" },
      { path: "empty", content: "" },
      { path: "script.sh", mode: "100755", content: "#!/bin/sh\necho hi\n" },
      { path: "link", mode: "120000", content: "README.md" },
      { path: "vendor/module", mode: "160000", content: "1234567890123456789012345678901234567890" },
      { path: "a/deeply/nested/directory/file.txt", content: "deep\n" },
      // Git sorts `sort/x` (a directory) after `sort.x` and before `sort0`.
      { path: "sort/x", content: "1" },
      { path: "sort.x", content: "2" },
      { path: "sort0", content: "3" },
      { path: "spaces and 'quotes'.txt", content: "4" },
      { path: "unicode/naïve-日本語-🦩.txt", content: "5" },
      { path: "unicode/！fullwidth.txt", content: "6" },
      { path: "text.txt", content: lines(2_000) },
      ...[1, 16_383, 16_384, 16_385, 32_768, 65_535, 65_536, 65_537, 300_000].map((size) => ({
        path: `sizes/${size}.bin`,
        content: noise(size, size),
      })),
    ],
  });
  for (let i = 0; i < 5; i++) {
    await commit(repo, {
      ref: main,
      parents: [main],
      message: `edit ${i}\n`,
      files: [{ path: "text.txt", content: lines(2_000, i * 300) }],
    });
  }
  await commit(repo, { ref: main, parents: [main], message: "no changes\n" });
  await commit(repo, { ref: main, parents: [main], message: "delete\n", files: [{ path: "sort0", content: null }] });

  await commit(repo, { ref: "refs/heads/feature/one", parents: [root], message: "one\n", files: [{ path: "one", content: "1" }] });
  await commit(repo, { ref: "refs/heads/feature/two", parents: [root], message: "two\n", files: [{ path: "two", content: "2" }] });
  await commit(repo, { ref: main, parents: [main, "refs/heads/feature/one", "refs/heads/feature/two"], message: "octopus\n" });
  await commit(repo, { ref: "refs/heads/unrelated", message: "another root\n", files: [{ path: "x", content: "x" }] });
  await commit(repo, { ref: "refs/heads/ünïcode", parents: [root], message: "" });

  const tree = await git(repo, ["rev-parse", `${main}^{tree}`]);
  const signed = await writeObject(
    repo,
    "commit",
    Buffer.concat([
      Buffer.from(
        `tree ${tree}\nparent ${root}\nauthor A <a@example.test> 1700000000 -0730\ncommitter C <c@example.test> 1700000001 +1245\n` +
          "encoding ISO-8859-1\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n tree 0000000000000000000000000000000000000001\n parent 0000000000000000000000000000000000000002\n -----END PGP SIGNATURE-----\n\n",
      ),
      Buffer.from("caf\u00e9\n\nparent 0000000000000000000000000000000000000003\n", "latin1"),
    ]),
  );
  await git(repo, ["update-ref", "refs/heads/signed", signed]);

  await git(repo, ["tag", "light", root]);
  await git(repo, ["tag", "-a", "-m", "annotated", "annotated", root]);
  await git(repo, ["tag", "-a", "-m", "tag of a tag", "nested", "annotated"]);
  await git(repo, ["tag", "-a", "-m", "tag of a tree", "tree", tree]);
  await git(repo, ["tag", "blob", `${main}:README.md`]);
  await git(repo, ["notes", "add", "-m", "a note", root]);
}

export interface RepoContents {
  refs: string[];
  objects: string[];
  /** The commits a shallow clone has without their parents. */
  shallow: string[];
  problems: string;
}

async function readShallow(repo: string): Promise<string[]> {
  const path = resolve(repo, await git(repo, ["rev-parse", "--git-path", "shallow"]));
  const content = await readFile(path, "utf8").catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return "";
    throw err;
  });
  return content.split("\n").filter(Boolean).sort();
}

/** Everything a repository's refs hold, and what `git fsck` has to say about it. */
export async function readContents(repo: string): Promise<RepoContents> {
  const [refs, objects, shallow, fsck] = await Promise.all([
    git(repo, ["for-each-ref", "--format=%(refname) %(objectname) %(objecttype) %(symref)"]),
    git(repo, ["rev-list", "--objects", "--no-object-names", "--all"]),
    readShallow(repo),
    runGit(repo, ["fsck", "--full", "--no-dangling", "--no-progress"]),
  ]);
  return {
    refs: refs.split("\n").filter(Boolean),
    objects: [...new Set(objects.split("\n"))].filter(Boolean).sort(),
    shallow,
    problems: fsck.code === 0 ? "" : `${fsck.stdout.toString("utf8")}${fsck.stderr}`,
  };
}
