import { gzipSync } from "node:zlib";
import * as fc from "fast-check";
import { buildPackfile, concatBytes, createGitBlob, createGitCommit, createGitTree, encodePktLine, FLUSH_PKT, ZERO_OID } from "@flamingo/core/git";
import { fuzzParameters, fuzzTimeout } from "@flamingo/core/git/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { expectSamePush } from "./compare.ts";
import { git } from "./git.ts";
import { commit } from "./history.ts";
import { remoteGit, ServerPair, type RemoteRepo, type RepoPair } from "./servers.ts";

/** What no Git client sends: requests of our own making against the HTTP endpoint. */

let servers: ServerPair;
let pair: RepoPair;
let repo: RemoteRepo;
let tip: string;

beforeAll(async () => {
  servers = await ServerPair.start();
  pair = await servers.createRepos();
  repo = pair.flamingo;
  const work = await servers.workspace.initRepo("work.git", ["--bare"]);
  tip = await commit(work, { ref: "refs/heads/main", message: "0\n", files: [{ path: "f", content: "f" }] });
  await expectSamePush(pair, work, ["main"]);
});
afterAll(() => servers?.close());

function post(service: string, body: Uint8Array, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(`${repo.url}/${service}`, {
    method: "POST",
    headers: { ...repo.headers, "Content-Type": `application/x-${service}-request`, ...headers },
    body: new Uint8Array(body),
  });
}

async function expectClientError(response: Response): Promise<void> {
  const body = (await response.json()) as { error?: { code?: string; hint?: string } };
  expect(response.status, JSON.stringify(body)).toBe(400);
  expect(body.error).toMatchObject({ code: "INVALID_QUERY", hint: expect.any(String) });
}

describe("requests no Git client makes", () => {
  it("answers damaged requests as the caller's mistake, and stays as it was", { timeout: fuzzTimeout(120_000) }, async () => {
    const blob = createGitBlob("new\n");
    const tree = createGitTree([{ mode: "100644", name: "f", oid: blob.oid }]);
    const next = createGitCommit({ tree: tree.oid, parents: [tip], message: "next", timestampSec: 1_700_000_000 });
    const requests = [
      { service: "git-receive-pack", version: "", body: concatBytes([encodePktLine(`${tip} ${next.oid} refs/heads/main\0report-status side-band-64k`), FLUSH_PKT, buildPackfile([next, tree, blob])]) },
      { service: "git-receive-pack", version: "", body: concatBytes([encodePktLine(`${ZERO_OID} ${tip} refs/heads/other\0report-status atomic`), FLUSH_PKT]) },
      { service: "git-upload-pack", version: "", body: concatBytes([encodePktLine(`want ${tip} side-band-64k ofs-delta\n`), FLUSH_PKT, encodePktLine("done\n")]) },
      { service: "git-upload-pack", version: "version=2", body: concatBytes([encodePktLine("command=fetch"), encodePktLine("agent=x"), new TextEncoder().encode("0001"), encodePktLine(`want ${tip}\n`), encodePktLine("done\n"), FLUSH_PKT]) },
      { service: "git-upload-pack", version: "version=2", body: concatBytes([encodePktLine("command=ls-refs\n"), new TextEncoder().encode("0001"), encodePktLine("peel\n"), FLUSH_PKT]) },
    ];
    const damageArb = fc.array(fc.record({ at: fc.nat(), remove: fc.nat(6), insert: fc.uint8Array({ maxLength: 6 }) }), { minLength: 1, maxLength: 3 });
    await fc.assert(
      fc.asyncProperty(fc.constantFrom(...requests), damageArb, fc.constantFrom("none", "gzip", "gzip in name only"), async ({ service, version, body }, damages, encoding) => {
        let damaged = Buffer.from(body);
        for (const { at, remove, insert } of damages) {
          const index = at % damaged.length;
          damaged = Buffer.concat([damaged.subarray(0, index), insert, damaged.subarray(index + remove)]);
        }
        const response = await post(service, encoding === "gzip" ? gzipSync(damaged) : damaged, {
          ...(version && { "Git-Protocol": version }),
          ...(encoding !== "none" && { "Content-Encoding": "gzip" }),
        });
        if (response.status === 200) await response.arrayBuffer();
        else await expectClientError(response);
      }),
      fuzzParameters(400),
    );

    // A damaged push may still have been a good one; whatever is there now has to be whole.
    const dir = servers.workspace.path("after");
    await remoteGit(repo, "/", ["clone", "--quiet", "--mirror", repo.url, dir]);
    await git(dir, ["fsck", "--full", "--strict", "--no-progress"]);
    await git(dir, ["merge-base", "--is-ancestor", tip, "refs/heads/main"]);
  });

  it("refuses a small request that inflates to a huge one", async () => {
    await expectClientError(await post("git-receive-pack", gzipSync(new Uint8Array(129 * 1024 * 1024)), { "Content-Encoding": "gzip" }));
  });

  it("refuses names that are not UTF-8 instead of storing them as something else", async () => {
    const command = Buffer.concat([Buffer.from(`${ZERO_OID} ${tip} refs/heads/`), Buffer.from([0xff, 0xfe]), Buffer.from("\0report-status")]);
    const response = await post("git-receive-pack", concatBytes([encodePktLine(new Uint8Array(command)), FLUSH_PKT]));
    expect(await response.text()).toContain("invalid ref name");
    expect(await remoteGit(repo, "/", ["ls-remote", repo.url])).not.toContain("\ufffd");
  });

  it("answers the empty request git sends to test the connection before a large push", async () => {
    const response = await post("git-receive-pack", FLUSH_PKT);
    expect(response.status).toBe(200);
  });
});
