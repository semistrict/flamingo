import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo, type Socket as NetSocket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { utf8Bytes } from "@flamingo/core";
import {
  deriveSshHostKey,
  runRsyncCommand,
  runScpCommand,
  runSftpSubsystem,
  serveSshConnection,
  VirtualSyncFs,
  type SyncCommitOptions,
  type VirtualFile,
} from "@flamingo/core/ssh";

function runCmd(
  bin: string,
  args: string[],
  cwd?: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString("utf8")));
    child.on("close", (code: number | null) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

function netSocketToWebStreams(sock: NetSocket): {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
} {
  const readable = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      const finish = () => {
        if (closed) return;
        closed = true;
        try {
          controller.close();
        } catch {
          // ignore if already canceled/closed
        }
      };
      sock.on("data", (chunk: Buffer) => {
        if (closed) return;
        try {
          controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
        } catch {
          closed = true;
        }
      });
      sock.on("end", finish);
      sock.on("close", finish);
      sock.on("error", () => finish());
    },
    cancel() {
      sock.destroy();
    },
  });

  const writable = new WritableStream<Uint8Array>({
    write(chunk) {
      return new Promise<void>((resolve, reject) => {
        if (sock.destroyed) {
          resolve();
          return;
        }
        sock.write(chunk, (err) => (err ? reject(err) : resolve()));
      });
    },
    close() {
      return new Promise<void>((resolve) => {
        if (sock.destroyed) {
          resolve();
          return;
        }
        sock.end(() => resolve());
      });
    },
    abort() {
      sock.destroy();
    },
  });

  return { readable, writable };
}

async function withSshTestServer(
  options: {
    secret?: string;
    validToken?: string;
    initialFiles?: VirtualFile[];
    readOnly?: boolean;
    rootPrefix?: string;
    onCommit?: (opts: SyncCommitOptions) => Promise<{ changed: boolean; summary: string }>;
  },
  fn: (ctx: { port: number; hostKey: string; token: string; commits: SyncCommitOptions[] }) => Promise<void>,
): Promise<void> {
  const hostKey = await deriveSshHostKey(options.secret ?? "test-secret-key-for-flamingo-ssh");
  const token = options.validToken ?? "fls1_testtoken123";
  const commits: SyncCommitOptions[] = [];
  let liveFiles = new Map<string, VirtualFile>((options.initialFiles ?? []).map((f) => [f.path, f]));

  const server = createServer((sock) => {
    const { readable, writable } = netSocketToWebStreams(sock);

    void serveSshConnection(
      { readable, writable },
      {
        hostKey,
        authenticate: async (username) => {
          if (username !== token) {
            return { ok: false, banner: "Invalid sync token." };
          }
          const fs = new VirtualSyncFs({
            files: [...liveFiles.values()],
            readOnly: Boolean(options.readOnly),
            rootPrefix: options.rootPrefix,
            commit: async (commitOpts) => {
              commits.push(commitOpts);
              if (options.onCommit) {
                const res = await options.onCommit(commitOpts);
                if (!commitOpts.dryRun) {
                  liveFiles = new Map(commitOpts.files);
                }
                return res;
              }
              if (!commitOpts.dryRun) {
                liveFiles = new Map(commitOpts.files);
              }
              return {
                changed: commitOpts.writtenPaths.size > 0 || commitOpts.deletedPaths.size > 0,
                summary: `Synced ${commitOpts.writtenPaths.size} written, ${commitOpts.deletedPaths.size} deleted`,
              };
            },
          });
          return { ok: true, session: { fs } };
        },
        onExec: async ({ fs }, command, channel) => {
          if (command.startsWith("rsync ")) {
            return runRsyncCommand(fs, command, channel);
          }
          if (command.startsWith("scp ")) {
            return runScpCommand(fs, command, channel);
          }
          await channel.writeStderr(`Unsupported command: ${command}\n`);
          return 1;
        },
        onSubsystem: async ({ fs }, subsystem, channel) => {
          if (subsystem === "sftp") {
            return runSftpSubsystem(fs, channel);
          }
          await channel.writeStderr(`Unsupported subsystem: ${subsystem}\n`);
          return 1;
        },
      },
    ).finally(() => {
      sock.end();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await fn({ port, hostKey: hostKey.authorizedKey, token, commits });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function sshRshString(port: number, hostKey: string): string {
  return `ssh -p ${port} -o BatchMode=yes -o UserKnownHostsFile=/dev/null -o StrictHostKeyChecking=yes -o 'KnownHostsCommand=/usr/bin/env echo [127.0.0.1]:${port} ${hostKey}'`;
}

describe("SSH2 + rsync + scp/SFTP end-to-end against real binaries", () => {
  it("supports rsync push, pull, dry-run, --delete, and validation rejection against real rsync + ssh", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "flamingo-rsync-test-"));
    try {
      const srcDir = join(tmp, "src");
      const dstDir = join(tmp, "dst");
      await mkdir(join(srcDir, "pages", "assets"), { recursive: true });
      await mkdir(join(srcDir, ".git"), { recursive: true });
      await mkdir(dstDir, { recursive: true });

      const binaryData = new Uint8Array(4096);
      for (let i = 0; i < binaryData.length; i++) binaryData[i] = (i * 37) & 0xff;

      await writeFile(join(srcDir, "flamingo.jsonc"), '{ "schemaVersion": 1, "name": "Demo" }\n');
      await writeFile(join(srcDir, "flamingo.rules"), "match /{document=**} { allow read: if true; }\n");
      await writeFile(join(srcDir, "pages", "index.html"), "<!doctype html><h1>Hello</h1>\n");
      await writeFile(join(srcDir, "pages", "assets", "logo.bin"), binaryData);
      await writeFile(join(srcDir, ".git", "HEAD"), "ref: refs/heads/main\n");

      const initialFiles: VirtualFile[] = [
        {
          path: "pages/stale.html",
          bytes: utf8Bytes("<h1>Old</h1>"),
          mtimeSec: 1_700_000_000,
          mode: 0o100644,
        },
      ];

      await withSshTestServer({ initialFiles }, async ({ port, hostKey, token, commits }) => {
        const rsh = sshRshString(port, hostKey);

        // 1. Dry-run push (-n)
        const dryRes = await runCmd("rsync", [
          "-av",
          "-n",
          "--exclude=.git",
          "-e",
          rsh,
          `${srcDir}/`,
          `${token}@127.0.0.1:/`,
        ]);
        expect(dryRes.code, dryRes.stderr).toBe(0);
        expect(commits).toHaveLength(1);
        expect(commits[0]!.dryRun).toBe(true);

        // 2. Real push with --delete (uploads 4 files, ignores .git, deletes pages/stale.html)
        const pushRes = await runCmd("rsync", [
          "-av",
          "--delete",
          "--exclude=.git",
          "-e",
          rsh,
          `${srcDir}/`,
          `${token}@127.0.0.1:/`,
        ]);
        expect(pushRes.code, pushRes.stderr).toBe(0);
        expect(commits).toHaveLength(2);
        const pushCommit = commits[1]!;
        expect(pushCommit.dryRun).toBe(false);
        expect(pushCommit.prune).toBe(true);
        expect([...pushCommit.writtenPaths].sort()).toEqual([
          "flamingo.jsonc",
          "flamingo.rules",
          "pages/assets/logo.bin",
          "pages/index.html",
        ]);
        expect([...pushCommit.deletedPaths]).toEqual(["pages/stale.html"]);

        // 3. Pull back into a clean directory and verify byte-for-byte equality (including binary)
        const pullRes = await runCmd("rsync", [
          "-av",
          "-e",
          rsh,
          `${token}@127.0.0.1:/`,
          `${dstDir}/`,
        ]);
        expect(pullRes.code, pullRes.stderr).toBe(0);
        expect(await readFile(join(dstDir, "flamingo.jsonc"), "utf8")).toBe('{ "schemaVersion": 1, "name": "Demo" }\n');
        expect(await readFile(join(dstDir, "pages", "index.html"), "utf8")).toBe("<!doctype html><h1>Hello</h1>\n");
        const pulledBin = new Uint8Array(await readFile(join(dstDir, "pages", "assets", "logo.bin")));
        expect(pulledBin).toEqual(binaryData);

        // 4. Reject invalid tokens cleanly (non-zero exit, no hang)
        const badAuth = await runCmd("rsync", [
          "-av",
          "-e",
          rsh,
          `wrongtoken@127.0.0.1:/`,
          `${dstDir}/`,
        ]);
        expect(badAuth.code).not.toBe(0);
      });

      // 5. Validation error on commit returns non-zero exit and prints error
      await withSshTestServer(
        {
          onCommit: async () => {
            throw new Error("Rules syntax error at line 1");
          },
        },
        async ({ port, hostKey, token }) => {
          const failRes = await runCmd("rsync", [
            "-av",
            "-e",
            sshRshString(port, hostKey),
            `${srcDir}/`,
            `${token}@127.0.0.1:/`,
          ]);
          expect(failRes.code).not.toBe(0);
          expect(failRes.stderr).toContain("Rules syntax error at line 1");
        },
      );
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }, 15_000);

  it("supports scp -r (SFTP v3) and scp -O -r (legacy SCP) push & pull", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "flamingo-scp-test-"));
    try {
      const srcDir = join(tmp, "src");
      const dstSftp = join(tmp, "dst-sftp");
      const dstLegacy = join(tmp, "dst-legacy");
      await mkdir(join(srcDir, "pages"), { recursive: true });
      await mkdir(dstSftp, { recursive: true });
      await mkdir(dstLegacy, { recursive: true });

      await writeFile(join(srcDir, "flamingo.rules"), "match /{d=**} { allow read: if true; }\n");
      await writeFile(join(srcDir, "pages", "index.html"), "<h1>SCP Works</h1>\n");

      await withSshTestServer({}, async ({ port, hostKey, token, commits }) => {
        const baseOpts = [
          "-P",
          String(port),
          "-o",
          "BatchMode=yes",
          "-o",
          "UserKnownHostsFile=/dev/null",
          "-o",
          "StrictHostKeyChecking=yes",
          "-o",
          `KnownHostsCommand=/usr/bin/env echo [127.0.0.1]:${port} ${hostKey}`,
        ];

        // 1. SFTP-backed scp -r push
        const pushSftp = await runCmd("scp", [
          "-r",
          ...baseOpts,
          join(srcDir, "flamingo.rules"),
          join(srcDir, "pages"),
          `${token}@127.0.0.1:/`,
        ]);
        expect(pushSftp.code, pushSftp.stderr).toBe(0);
        expect(commits).toHaveLength(1);
        expect(commits[0]!.protocol).toBe("sftp");
        expect([...commits[0]!.writtenPaths].sort()).toEqual(["flamingo.rules", "pages/index.html"]);

        // 2. SFTP-backed scp -r pull
        const pullSftp = await runCmd("scp", [
          "-r",
          ...baseOpts,
          `${token}@127.0.0.1:/pages`,
          dstSftp,
        ]);
        expect(pullSftp.code, pullSftp.stderr).toBe(0);
        expect(await readFile(join(dstSftp, "pages", "index.html"), "utf8")).toBe("<h1>SCP Works</h1>\n");

        // 3. Legacy scp -O -r pull
        const pullLegacy = await runCmd("scp", [
          "-O",
          "-r",
          ...baseOpts,
          `${token}@127.0.0.1:/pages`,
          dstLegacy,
        ]);
        expect(pullLegacy.code, pullLegacy.stderr).toBe(0);
        expect(await readFile(join(dstLegacy, "index.html"), "utf8")).toBe("<h1>SCP Works</h1>\n");
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }, 15_000);
});
