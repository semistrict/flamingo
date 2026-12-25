import { spawn } from "node:child_process";
import { FlamingoError } from "@flamingo/protocol";

export interface GitRunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface GitRunOptions {
  cwd: string;
  env?: Record<string, string | undefined>;
  /** Bearer token to sign in to the site's Git repository with. */
  token?: string;
}

/**
 * Ephemeral Git credential helper that supplies the bearer token from `FLAMINGO_GIT_TOKEN`
 * via stdin/stdout so the token never appears on argv (visible in `ps`).
 */
const GIT_ENV_CREDENTIAL_HELPER =
  '!f() { test "$1" = get && printf "username=flamingo\\npassword=%s\\n" "$FLAMINGO_GIT_TOKEN"; }; f';

export function runGit(args: string[], opts: GitRunOptions): Promise<GitRunResult> {
  const fullArgs = opts.token
    ? ["-c", "credential.helper=", "-c", `credential.helper=${GIT_ENV_CREDENTIAL_HELPER}`, ...args]
    : args;
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn("git", fullArgs, {
      cwd: opts.cwd,
      env: {
        ...process.env,
        ...opts.env,
        ...(opts.token ? { FLAMINGO_GIT_TOKEN: opts.token } : {}),
        // Never hang waiting for an interactive terminal prompt inside CLI workflows.
        GIT_TERMINAL_PROMPT: "0",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => outChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => errChunks.push(chunk));
    child.on("error", (err) => {
      rejectPromise(
        new FlamingoError("INTERNAL_ERROR", `Failed to execute git: ${err.message}`, {
          hint: "Ensure `git` is installed and available on PATH.",
        }),
      );
    });
    child.on("close", (code) => {
      resolvePromise({
        code: code ?? 1,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
      });
    });
  });
}
