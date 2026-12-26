import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { connect } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { FlamingoError } from "@flamingo/protocol";
import type { CliIo } from "../cli-command.ts";
import { lastLines, notInstalledHint, spawnProjectCommand } from "./command.ts";

/** The frontend dev server that `dev.command` started. */
export interface DevServer {
  /** Rejects with what it printed when it ends without having been stopped. */
  ended: Promise<never>;
  stop(): Promise<void>;
}

interface DevServerOptions {
  io: Pick<CliIo, "env" | "stderr">;
  projectDir: string;
  /** `dev.command` */
  command: string;
  /** `dev.upstream`: where it can be reached once it runs. */
  upstream: string;
}

const LOOK_AGAIN_MS = 50;
/** For a server that does not end when asked to. */
const STOP_MS = 5_000;
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/** Run `dev.command`, and wait until its server can be reached. */
export async function startDevServer({ io, projectDir, command, upstream }: DevServerOptions): Promise<DevServer> {
  if (await isListening(upstream)) {
    throw new FlamingoError("INVALID_QUERY", `Something else already listens at ${upstream}, where dev.command is to start its server.`, {
      details: { command, upstream },
      hint: `Stop it, or change the port in both 'dev.command' and 'dev.upstream' of flamingo.jsonc. If it is this project's own server, use it with --upstream ${upstream}.`,
    });
  }

  io.stderr(`Running dev.command: ${command}`);
  const output: string[] = [];
  const child = spawnProjectCommand(projectDir, command, {
    env: io.env,
    // A process group of its own, so that stopping it also stops what the shell started.
    detached: process.platform !== "win32",
    onLine(line) {
      output.push(line);
      if (output.length > 100) output.shift();
      io.stderr(line);
    },
  });
  const stopWithThisProcess = endWithProcess(child);

  let isStopping = false;
  let isOver = false;
  // `close` comes once everything that writes to its output is gone, not only the shell.
  const closed = once(child, "close").finally(() => {
    isOver = true;
    stopWithThisProcess();
  });
  const ended = closed.then(([code]) => {
    if (isStopping) return new Promise<never>(() => {});
    throw new FlamingoError("INTERNAL_ERROR", `dev.command '${command}' ended with code ${code ?? "unknown"}.${lastLines(output)}`, {
      details: { command, exitCode: code },
      hint: notInstalledHint(projectDir, command, code) ?? "Fix what it printed, or start the server yourself and pass its address with --upstream.",
    });
  });
  // Whoever waits for it hears of it; nobody may be waiting yet.
  ended.catch(() => {});

  const stop = async () => {
    isStopping = true;
    if (!isOver) killTree(child, "SIGTERM");
    const force = setTimeout(() => killTree(child, "SIGKILL"), STOP_MS);
    await closed.catch(() => {});
    clearTimeout(force);
  };

  const listening = async () => {
    while (!isOver && !(await isListening(upstream))) await sleep(LOOK_AGAIN_MS);
  };
  await Promise.race([listening(), ended]);
  return { ended, stop };
}

function isListening(url: string): Promise<boolean> {
  const { hostname, port, protocol } = new URL(url);
  return new Promise((resolve) => {
    const socket = connect({
      host: hostname.replace(/^\[|\]$/g, ""),
      port: Number(port) || (protocol === "https:" ? 443 : 80),
    });
    const answer = (is: boolean) => {
      socket.destroy();
      resolve(is);
    };
    socket.once("connect", () => answer(true)).once("error", () => answer(false));
  });
}

/** In a group of its own, the server gets no Ctrl+C from the terminal, so it is passed on. */
function endWithProcess(child: ChildProcess): () => void {
  const kill = () => killTree(child, "SIGTERM");
  const onSignal = (signal: NodeJS.Signals) => {
    kill();
    stopListening();
    // Listening for the signal kept it from ending this process, which nobody else may do now.
    if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
  };
  const stopListening = () => {
    process.off("exit", kill);
    for (const signal of SIGNALS) process.off(signal, onSignal);
  };
  process.once("exit", kill);
  for (const signal of SIGNALS) process.once(signal, onSignal);
  return stopListening;
}

function killTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  if (process.platform === "win32") {
    spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch {
    // It is gone already.
  }
}
