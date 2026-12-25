import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FlamingoError } from "@flamingo/protocol";
import { WebSocket as NodeWs } from "ws";
import { bridgeNodeWebSocketToLocal, LocalWebSocketPair } from "../runtime/websockets.ts";

/** How long Chrome may take to open its DevTools port: a cold start on a busy machine takes seconds. */
const START_DEADLINE_MS = 30_000;
const STOP_DEADLINE_MS = 5_000;
const KEPT_STDERR_CHARS = 2_000;

const ARGUMENTS = [
  "--headless=new",
  "--remote-debugging-port=0",
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-background-networking",
  "--disable-component-update",
  "--disable-default-apps",
  "--disable-dev-shm-usage",
  "--disable-extensions",
  // A site's frame in a process of its own is laid out at half the width when the device scale is 2.
  "--disable-features=IsolateSandboxedIframes",
  "--disable-sync",
  "--hide-scrollbars",
  "--mute-audio",
  "--password-store=basic",
  "--use-mock-keychain",
];

interface RunningChrome {
  /** The browser's DevTools socket, `ws://127.0.0.1:<port>/devtools/browser/<id>`. */
  devtoolsUrl: string;
  isRunning(): boolean;
  stop(): Promise<void>;
}

function chromeError(executable: string, reason: string, stderr: string): FlamingoError {
  return new FlamingoError("UPSTREAM_UNAVAILABLE", `Could not start ${executable}: ${reason}`, {
    details: { executable, ...(stderr.trim() ? { stderr: stderr.trim().slice(-KEPT_STDERR_CHARS) } : {}) },
    hint: "Chrome does not start inside the sandbox that some coding agents run commands in: if this is one, run the command outside it. Otherwise, set CHROME_PATH to another Chrome or Chromium, or open the site's address in a browser yourself.",
  });
}

function hasExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

/** Start `executable` without a window, on a profile of its own that is deleted when it stops. */
async function startChrome(executable: string): Promise<RunningChrome> {
  const profileDir = await mkdtemp(join(tmpdir(), "flamingo-chrome-"));
  // Chrome's own sandbox cannot run as root, which is what containers usually run as.
  const asRoot = process.getuid?.() === 0 ? ["--no-sandbox"] : [];
  const child = spawn(executable, [...ARGUMENTS, ...asRoot, `--user-data-dir=${profileDir}`, "about:blank"], {
    stdio: ["ignore", "ignore", "pipe"],
  });
  const killWithUs = () => child.kill("SIGKILL");
  process.once("exit", killWithUs);

  const stop = async () => {
    process.off("exit", killWithUs);
    if (child.pid !== undefined && !hasExited(child)) {
      // Not `exit`: its helper processes, which share its stderr, outlive it for a moment and still write to the profile.
      const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
      child.kill();
      const force = setTimeout(() => child.kill("SIGKILL"), STOP_DEADLINE_MS);
      let giveUp: ReturnType<typeof setTimeout> | undefined;
      const tooLong = new Promise<void>((resolve) => (giveUp = setTimeout(resolve, 2 * STOP_DEADLINE_MS)));
      await Promise.race([closed, tooLong]);
      clearTimeout(force);
      clearTimeout(giveUp);
    }
    // A leftover temporary directory is no failure.
    await rm(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
  };

  let stderr = "";
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    const devtoolsUrl = await new Promise<string>((resolve, reject) => {
      deadline = setTimeout(
        () => reject(chromeError(executable, `no DevTools port within ${START_DEADLINE_MS / 1000}s.`, stderr)),
        START_DEADLINE_MS,
      );
      child.once("error", (err) => reject(chromeError(executable, err.message, stderr)));
      // Not `exit`, which can come before the last of what it printed.
      child.once("close", (code, signal) => reject(chromeError(executable, `it exited (${signal ?? code}).`, stderr)));
      child.stderr!.setEncoding("utf8").on("data", (chunk: string) => {
        stderr = (stderr + chunk).slice(-2 * KEPT_STDERR_CHARS);
        const url = /DevTools listening on (ws:\/\/\S+)/.exec(stderr)?.[1];
        if (url) resolve(url);
      });
    });
    return { devtoolsUrl, isRunning: () => !hasExited(child), stop };
  } catch (err) {
    await stop();
    throw err;
  } finally {
    clearTimeout(deadline);
  }
}

/** A WebSocket upgrade as `fetch` answers it in the Workers runtime, which the preview code expects. */
async function openDevtoolsSocket(url: string): Promise<Response> {
  // Screenshots come back as one message, and DevTools offers no compression.
  const socket = new NodeWs(url, { perMessageDeflate: false, maxPayload: 256 * 1024 * 1024 });
  await new Promise<void>((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  const pair = new LocalWebSocketPair();
  bridgeNodeWebSocketToLocal(socket, pair[0]);
  return { status: 101, headers: new Headers(), webSocket: pair[1] } as unknown as Response;
}

export interface LocalChrome {
  /** Stands in for the Worker's `BROWSER_CDP` service binding: the DevTools HTTP and WebSocket endpoints. */
  fetch(url: string, init?: RequestInit): Promise<Response>;
  close(): Promise<void>;
}

/** The Chrome at `executable`, started by the first request that needs it and again if it dies. */
export function localChrome(executable: string): LocalChrome {
  let chrome: Promise<RunningChrome> | null = null;
  let closed = false;

  const running = async (): Promise<RunningChrome> => {
    if (closed) throw new FlamingoError("UPSTREAM_UNAVAILABLE", "The local emulator is closing.");
    const current = await chrome?.catch(() => null);
    if (current?.isRunning()) return current;
    await current?.stop();
    chrome = startChrome(executable);
    return chrome;
  };
  // One at a time, so that two first previews share one Chrome.
  let turn: Promise<unknown> = Promise.resolve();
  const inTurn = (): Promise<RunningChrome> => {
    const next = turn.then(running, running);
    turn = next;
    return next;
  };

  return {
    async fetch(url, init) {
      const { devtoolsUrl } = await inTurn();
      const { pathname, search } = new URL(url);
      const target = new URL(`${pathname}${search}`, devtoolsUrl);
      if (new Headers(init?.headers).get("Upgrade")?.toLowerCase() === "websocket") {
        return openDevtoolsSocket(target.href);
      }
      target.protocol = "http:";
      return fetch(target, init);
    },
    async close() {
      closed = true;
      await turn.catch(() => {});
      await (await chrome?.catch(() => null))?.stop();
    },
  };
}
