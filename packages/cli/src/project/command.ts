import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { createInterface } from "node:readline";

type Env = Record<string, string | undefined>;

/**
 * Start a shell command of `flamingo.jsonc` in the project. As in a script of `package.json`, it can
 * name the programs of the project's own packages.
 */
export function spawnProjectCommand(
  projectDir: string,
  command: string,
  { env, onLine, ...options }: { env?: Env; onLine(line: string): void } & Pick<SpawnOptions, "detached">,
): ChildProcess {
  const cwd = resolve(projectDir);
  const child = spawn(command, {
    ...options,
    cwd,
    shell: true,
    env: withPackagePrograms(cwd, { ...process.env, ...env }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  for (const input of [child.stdout!, child.stderr!]) createInterface({ input }).on("line", (line) => line && onLine(line));
  return child;
}

function withPackagePrograms(projectDir: string, env: Env): Env {
  // Windows calls it `Path`, and an environment that was copied finds it only by that name.
  const name = Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
  const programs = join(projectDir, "node_modules", ".bin");
  return { ...env, [name]: env[name] ? `${programs}${delimiter}${env[name]}` : programs };
}

/** What to do first when `command` failed because pnpm or the project's packages are not there; null when they are. */
export function notInstalledHint(projectDir: string, command: string, exitCode: unknown): string | null {
  // How a shell says that there is no such program.
  if (exitCode === 127 && command.startsWith("pnpm ")) {
    return "pnpm is not installed: run 'npm install -g pnpm', then 'pnpm install'. Or name another package manager in flamingo.jsonc: site.build and dev.command.";
  }
  const isMissing = existsSync(join(projectDir, "package.json")) && !existsSync(join(projectDir, "node_modules"));
  return isMissing ? "The project's packages are not installed: run 'pnpm install' first (or 'npm install', if the project uses npm)." : null;
}

/** The last lines a command printed, for its error. */
export function lastLines(lines: readonly string[]): string {
  return lines.slice(-20).map((line) => `\n${line}`).join("");
}
