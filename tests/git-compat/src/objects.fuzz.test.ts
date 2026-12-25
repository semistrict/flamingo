import { createHash } from "node:crypto";
import * as fc from "fast-check";
import {
  buildGitTreeFromFiles,
  buildPackfile,
  createGitCommit,
  isValidRefName,
  parsePackfile,
  type GitObject,
} from "@flamingo/core/git";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fuzzParameters, fuzzTimeout } from "@flamingo/core/git/testing";
import { git, runGit, Workspace } from "./git.ts";

let workspace: Workspace;
beforeAll(async () => {
  workspace = await Workspace.create();
});
afterAll(() => workspace?.remove());

/** The objects in a repository, as `<type> <oid>`. */
async function storedObjects(repo: string): Promise<string[]> {
  const list = await git(repo, ["cat-file", "--batch-all-objects", "--batch-check=%(objecttype) %(objectname)"]);
  return list.split("\n").filter(Boolean).sort();
}

const described = (objects: readonly GitObject[]) => objects.map((o) => `${o.type} ${o.oid}`).sort();

/** Names whose order differs between bytes, UTF-16 units and locales, and files next to directories. */
const nameArb = fc.oneof(
  fc.constantFrom("a", "a.b", "a-b", "a0", "A", "b", "é", "é", "🦩", "！", "\uffee", "\ue000", " ", "\u3000"),
  fc.string({ unit: "grapheme", minLength: 1, maxLength: 6 }).filter((s) => !/[/\0]/.test(s) && s.isWellFormed() && !isDotGit(s)),
);

/** Names Git's own fsck refuses, some by how a file system would fold them. */
function isDotGit(name: string): boolean {
  return name === "." || name === ".." || /git/i.test(name.normalize("NFKD"));
}

const contentArb = fc.oneof(
  fc.uint8Array({ maxLength: 200 }),
  fc.record({ byte: fc.nat(255), size: fc.constantFrom(16_383, 16_384, 16_385, 65_536, 200_000) }).map(({ byte, size }) => new Uint8Array(size).fill(byte)),
);

const filesArb = fc
  .array(fc.tuple(fc.array(nameArb, { minLength: 1, maxLength: 4 }), contentArb), { maxLength: 25 })
  .map((entries) => {
    const files = new Map<string, Uint8Array>();
    const directories = new Set<string>();
    for (const [segments, content] of entries) {
      const parents = segments.slice(1).map((_, i) => segments.slice(0, i + 1).join("/"));
      const path = segments.join("/");
      if (directories.has(path) || parents.some((parent) => files.has(parent))) continue;
      for (const parent of parents) directories.add(parent);
      files.set(path, content);
    }
    return files;
  });

describe("objects and packs, checked by Git", () => {
  it("writes trees, commits and packs that git index-pack and fsck accept", { timeout: fuzzTimeout(120_000) }, async () => {
    await fc.assert(
      fc.asyncProperty(filesArb, fc.string({ unit: "grapheme" }).filter((s) => !s.includes("\0")), async (files, message) => {
        const tree = buildGitTreeFromFiles(files);
        const commit = createGitCommit({ tree: tree.rootTreeOid, message, timestampSec: 1_700_000_000 });
        const objects = [...tree.objects, commit];
        const repo = await workspace.initRepo("written.git", ["--bare"]);
        await git(repo, ["index-pack", "--stdin", "--strict"], { input: buildPackfile(objects) });
        await git(repo, ["update-ref", "refs/heads/main", commit.oid]);
        await git(repo, ["fsck", "--full", "--strict", "--no-progress"]);
        expect(await storedObjects(repo)).toEqual(described(objects));
      }),
      fuzzParameters(40),
    );
  });

  it("reads every pack git pack-objects writes", { timeout: fuzzTimeout(120_000) }, async () => {
    const versionsArb = fc.array(
      fc.record({ file: fc.nat(3), size: fc.constantFrom(0, 10, 1_000, 40_000), edits: fc.array(fc.nat(999), { maxLength: 5 }) }),
      { minLength: 1, maxLength: 15 },
    );
    await fc.assert(
      fc.asyncProperty(
        versionsArb,
        fc.record({ window: fc.constantFrom(0, 1, 10, 250), depth: fc.constantFrom(0, 1, 50, 4_000), level: fc.integer({ min: 0, max: 9 }), ofs: fc.boolean() }),
        async (versions, pack) => {
          const repo = await workspace.initRepo("packed.git", ["--bare"]);
          const objects = versions.map(({ file, size, edits }) => {
            const rows = Array.from({ length: Math.ceil(size / 10) }, (_, i) => `${file}:${String(i).padStart(7, "0")}\n`);
            for (const edit of edits) if (rows.length > 0) rows[edit % rows.length] = `edited ${edit}\n`;
            return rows.join("");
          });
          const ids: string[] = [];
          for (const content of objects) ids.push(await git(repo, ["hash-object", "-w", "--stdin"], { input: content }));
          const { stdout, code, stderr } = await runGit(
            repo,
            ["pack-objects", "--stdout", "--quiet", `--window=${pack.window}`, `--depth=${pack.depth}`, `--compression=${pack.level}`, ...(pack.ofs ? ["--delta-base-offset"] : [])],
            { input: `${ids.join("\n")}\n` },
          );
          expect(code, stderr).toBe(0);
          expect(described(await parsePackfile(stdout))).toEqual(await storedObjects(repo));
        },
      ),
      fuzzParameters(25),
    );
  });

  it("agrees with git index-pack on which damaged packs are still packs", { timeout: fuzzTimeout(120_000) }, async () => {
    const repo = await workspace.initRepo("seed.git", ["--bare"]);
    const text = Array.from({ length: 40 }, (_, i) => `row ${i}\n`).join("");
    const ids: string[] = [];
    for (const content of ["", "x", text, `${text}more\n`, text.replace("row 7", "ROW 7")]) {
      ids.push(await git(repo, ["hash-object", "-w", "--stdin"], { input: content }));
    }
    const packs = await Promise.all(
      [[], ["--delta-base-offset"]].map(async (flags) =>
        (await runGit(repo, ["pack-objects", "--stdout", "--quiet", ...flags], { input: `${ids.join("\n")}\n` })).stdout,
      ),
    );

    const damageArb = fc.oneof(
      fc.record({ kind: fc.constant("set" as const), at: fc.nat(), value: fc.nat(255) }),
      fc.record({ kind: fc.constant("insert" as const), at: fc.nat(), value: fc.nat(255) }),
      fc.record({ kind: fc.constant("remove" as const), at: fc.nat(), value: fc.integer({ min: 1, max: 8 }) }),
    );
    await fc.assert(
      fc.asyncProperty(fc.nat(1), fc.array(damageArb, { maxLength: 3 }), async (which, damages) => {
        const body = [...packs[which]!.subarray(0, -20)];
        for (const { kind, at, value } of damages) {
          const index = at % body.length;
          if (kind === "set") body[index] = value;
          else if (kind === "insert") body.splice(index, 0, value);
          else body.splice(index, value);
        }
        // A true checksum, so the damage gets past the first check.
        const damaged = Buffer.concat([Buffer.from(body), createHash("sha1").update(Buffer.from(body)).digest()]);

        const target = await workspace.initRepo("damaged.git", ["--bare"]);
        const verdict = await runGit(target, ["index-pack", "--stdin"], { input: damaged });
        const ours = await parsePackfile(damaged).then(described, (err: Error) => `refused: ${err.message}`);
        if (verdict.code === 0) expect(ours).toEqual(await storedObjects(target));
        else expect(ours, `git: ${verdict.stderr}`).toMatch(/^refused/);
      }),
      fuzzParameters(300),
    );
  });

  it("allows the ref names git check-ref-format does", { timeout: fuzzTimeout(120_000) }, async () => {
    const pieceArb = fc.oneof(
      fc.constantFrom("/", ".", "..", ".lock", "@", "{", "@{", "~", "^", ":", "?", "*", "[", "]", "\\", " ", "\t", "\x7f", "\x01", "-", "a", "main", "é", "\u00a0", "\u3000", "🦩"),
      fc.string({ unit: "binary", maxLength: 3 }).filter((s) => !s.includes("\0") && s.isWellFormed()),
    );
    const refArb = fc.tuple(fc.constantFrom("refs/heads/", "refs/tags/", "refs/", ""), fc.array(pieceArb, { maxLength: 6 })).map(([prefix, rest]) => prefix + rest.join(""));
    const root = await workspace.initRepo("names.git", ["--bare"]);
    await fc.assert(
      fc.asyncProperty(refArb, async (name) => {
        // As a server Git also wants a directory below `refs/`, as in `refs/heads/x`.
        const valid = name.startsWith("refs/") && name.split("/").length >= 3 && (await runGit(root, ["check-ref-format", name])).code === 0;
        expect(isValidRefName(name)).toBe(valid);
      }),
      fuzzParameters(600),
    );
  });
});
