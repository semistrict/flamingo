import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface GitResult {
  code: number;
  stdout: Buffer;
  stderr: string;
}

export interface GitRunOptions {
  input?: string | Uint8Array;
  /** Extra `-c key=value` configuration for this call. */
  config?: Readonly<Record<string, string>>;
}

/** Git's environment with nothing of this machine's in it: no user config, identity, or clock. */
export const GIT_ENV: NodeJS.ProcessEnv = {
  PATH: process.env.PATH,
  HOME: "/nonexistent",
  LC_ALL: "C",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: "Compat Test",
  GIT_AUTHOR_EMAIL: "compat@example.test",
  GIT_AUTHOR_DATE: "1700000000 +0000",
  GIT_COMMITTER_NAME: "Compat Test",
  GIT_COMMITTER_EMAIL: "compat@example.test",
  GIT_COMMITTER_DATE: "1700000000 +0000",
};

const BASE_CONFIG: Readonly<Record<string, string>> = {
  "init.defaultBranch": "main",
  "advice.detachedHead": "false",
  // Background maintenance would outlive the command and race the directory's cleanup.
  "gc.auto": "0",
  "maintenance.auto": "false",
};

/** Run the real `git`, whatever it exits with. */
export function runGit(cwd: string, args: readonly string[], options: GitRunOptions = {}): Promise<GitResult> {
  const config = Object.entries({ ...BASE_CONFIG, ...options.config }).flatMap(([k, v]) => ["-c", `${k}=${v}`]);
  return new Promise((resolve, reject) => {
    const child = spawn("git", [...config, ...args], { cwd, env: GIT_ENV, stdio: "pipe" });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.on("error", reject);
    child.on("close", (code) =>
      resolve({ code: code ?? 1, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString("utf8") }),
    );
    // Git may exit without reading all its input (EPIPE); its exit code says what happened.
    child.stdin.on("error", () => {});
    child.stdin.end(options.input);
  });
}

/** Run `git`, failing on a non-zero exit, and return its trimmed output. */
export async function git(cwd: string, args: readonly string[], options: GitRunOptions = {}): Promise<string> {
  const result = await runGit(cwd, args, options);
  if (result.code !== 0) {
    throw new Error(`git ${args.join(" ")} exited ${result.code}:\n${result.stdout.toString("utf8")}${result.stderr}`);
  }
  return result.stdout.toString("utf8").trim();
}

/** Temporary directories, removed together. */
export class Workspace {
  readonly #root: string;
  #next = 0;

  private constructor(root: string) {
    this.#root = root;
  }

  static async create(): Promise<Workspace> {
    return new Workspace(await mkdtemp(join(tmpdir(), "flamingo-git-compat-")));
  }

  /** A path nothing exists at yet. */
  path(label: string): string {
    return join(this.#root, `${this.#next++}-${label}`);
  }

  async initRepo(label: string, args: readonly string[] = []): Promise<string> {
    const dir = this.path(label);
    await git(this.#root, ["init", "--quiet", ...args, dir]);
    return dir;
  }

  async remove(): Promise<void> {
    await rm(this.#root, { recursive: true, force: true });
  }
}
