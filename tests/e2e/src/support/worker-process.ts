import { spawn, type ChildProcess } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { createWriteStream, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { E2E_SECRETS } from "./flamingo.ts";

/**
 * Built Flamingo Workers served locally (`vite preview` of the `e2e`-mode build output), each with
 * its own port and its own Durable Object / R2 state directory, which outlives the process: a
 * restart (or another build serving the same directory) finds the same organizations, databases,
 * files and pending alarms. Every process started here is stopped by its fixture, and killed when
 * the test process exits in any case.
 */

export const REPO_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
export const APP_DIR = path.join(REPO_DIR, "apps/cloudflare");

/** Generated per test run: workload identity tokens (customer-managed keys) are signed with it. It protects nothing. */
const WORKLOAD_IDENTITY_KEY = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({
  type: "pkcs8",
  format: "pem",
}) as string;

/** Bindings every Worker gets (the secrets `cloudflare.config.ts` declares). */
const BASE_ENV: Record<string, string> = {
  ...E2E_SECRETS,
  WORKLOAD_IDENTITY_KEY,
  // Test-only origin key seed (32 bytes of 0x07), so `/.well-known/bouncer.json` publishes a key.
  BOUNCER_ORIGIN_SEED: "bqs_BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc",
  // Keep the Worker offline: no default extension downloads.
  FEATURED_EXTENSIONS: "",
};

const live = new Set<ChildProcess>();
process.on("exit", () => {
  for (const child of live) killGroup(child, "SIGKILL");
});

function killGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    // already gone
  }
}

export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}

export interface WorkerOptions {
  /** Shown in logs and errors. */
  name: string;
  /** The `apps/cloudflare` directory of the checkout whose build is served. */
  appDir?: string;
  /** Durable Object and R2 state, kept across restarts. */
  stateDir: string;
  /** The process's output goes here (appended across restarts). */
  logFile: string;
  /**
   * How the build is told where its state is: `env` (`FLAMINGO_STATE_DIR`, read by this checkout's
   * `vite.config.ts`) or `symlink` (`<appDir>/.cloudflare/state` points at `stateDir`, for builds of
   * other versions, whose config has no such setting; that checkout then serves one Worker at a time).
   */
  stateVia?: "env" | "symlink";
  /** Bindings beyond the base ones. */
  env?: Record<string, string>;
  /** Serve on this port (e.g. the port an earlier Worker on the same state served, so URLs keep their origin); default: a free one. */
  port?: number;
}

export class WorkerProcess {
  readonly options: Required<Omit<WorkerOptions, "env" | "port">> & { env: Record<string, string> };
  readonly port: number;
  #child: ChildProcess | null = null;

  private constructor(options: WorkerOptions, port: number) {
    const { port: _port, ...rest } = options;
    this.options = { appDir: APP_DIR, stateVia: "env", env: {}, ...rest };
    this.port = port;
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  static async start(options: WorkerOptions): Promise<WorkerProcess> {
    const worker = new WorkerProcess(options, options.port ?? (await freePort()));
    await worker.#start();
    return worker;
  }

  async #start(): Promise<void> {
    const { appDir, stateDir, logFile, stateVia, env, name } = this.options;
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(path.dirname(logFile), { recursive: true });
    if (stateVia === "symlink") {
      const link = path.join(appDir, ".cloudflare/state");
      mkdirSync(path.dirname(link), { recursive: true });
      if (existsSync(link) || isSymlink(link)) rmSync(link, { recursive: true, force: true });
      symlinkSync(stateDir, link, "dir");
    }
    const log = createWriteStream(logFile, { flags: "a" });
    log.write(`\n=== ${new Date().toISOString()} starting ${name} on ${this.url} (state ${stateDir})\n`);
    const child = spawn(
      path.join(appDir, "node_modules/.bin/vite"),
      // `--bypass-lock`: several Workers of one checkout are served at once, each on its own port and state.
      ["preview", "--host", "127.0.0.1", "--port", String(this.port), "--strictPort", "--bypass-lock"],
      {
        cwd: appDir,
        env: { ...process.env, ...BASE_ENV, ...env, ...(stateVia === "env" ? { FLAMINGO_STATE_DIR: stateDir } : {}) },
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    live.add(child);
    child.stdout!.pipe(log, { end: false });
    child.stderr!.pipe(log, { end: false });
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    exited.then(() => {
      live.delete(child);
      log.end(`=== ${name} exited (${child.exitCode ?? child.signalCode})\n`);
    });
    this.#child = child;
    // Ready when it serves a request; fails at once if the process dies first.
    const deadline = Date.now() + 90_000;
    for (;;) {
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`Worker ${name} exited before serving requests:\n${this.logTail()}`);
      }
      try {
        const res = await fetch(`${this.url}/llms.txt`, { signal: AbortSignal.timeout(5_000) });
        if (res.ok) return;
      } catch {
        // not listening yet
      }
      if (Date.now() > deadline) {
        await this.stop();
        throw new Error(`Worker ${name} did not serve requests within 90 s:\n${this.logTail()}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }

  /** Stop the process (its whole process group): gracefully, or with `SIGKILL` as a crash would. */
  async stop(signal: NodeJS.Signals = "SIGTERM"): Promise<void> {
    const child = this.#child;
    this.#child = null;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    killGroup(child, signal);
    const forced = setTimeout(() => killGroup(child, "SIGKILL"), 10_000);
    await exited;
    clearTimeout(forced);
    // workerd runs in the same group: make sure nothing of it is left.
    killGroup(child, "SIGKILL");
  }

  /** Stop and start again on the same port and state: everything held in memory (cached keys, credentials) is gone. */
  async restart(signal: NodeJS.Signals = "SIGTERM"): Promise<void> {
    await this.stop(signal);
    await this.#start();
  }

  logTail(lines = 60): string {
    try {
      return readFileSync(this.options.logFile, "utf8").split("\n").slice(-lines).join("\n");
    } catch {
      return "(no log)";
    }
  }
}

function isSymlink(p: string): boolean {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

/** Run a command to completion (output appended to `logFile`); throws with the log's tail on failure. */
export async function run(command: string, args: string[], options: { cwd: string; logFile: string; env?: Record<string, string> }): Promise<string> {
  mkdirSync(path.dirname(options.logFile), { recursive: true });
  const log = createWriteStream(options.logFile, { flags: "a" });
  log.write(`\n$ ${command} ${args.join(" ")}   (in ${options.cwd})\n`);
  let stdout = "";
  const child = spawn(command, args, { cwd: options.cwd, env: { ...process.env, ...options.env }, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString();
    log.write(chunk);
  });
  child.stderr.pipe(log, { end: false });
  const code = await new Promise<number | null>((resolve) => child.once("close", resolve));
  await new Promise<void>((resolve) => log.end(resolve));
  if (code !== 0) {
    const tail = readFileSync(options.logFile, "utf8").split("\n").slice(-40).join("\n");
    throw new Error(`${command} ${args.join(" ")} failed (exit ${code}) in ${options.cwd}:\n${tail}`);
  }
  return stdout;
}

/** Build a checkout's Worker the way the tests serve it: browser bundle, then the `e2e`-mode Worker build. */
export async function buildWorker(repoDir: string, logFile: string): Promise<void> {
  await run("pnpm", ["--filter", "@flamingo/cloudflare", "run", "build:browser"], { cwd: repoDir, logFile });
  await run("pnpm", ["--filter", "@flamingo/cloudflare", "exec", "vite", "build", "--mode", "e2e"], { cwd: repoDir, logFile });
}
