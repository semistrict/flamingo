import { spawn } from "node:child_process";
import { rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { ToolCall, Transcript } from "../transcript.ts";
import { REPO_ROOT } from "../workspace.ts";
import type { AgentRun } from "./agent.ts";

/** Enough for a coding agent, and nothing that reaches past the workspace (web, schedules, other agents). */
const TOOLS = ["Bash", "Read", "Edit", "Write", "ToolSearch"];

/**
 * With a longer CLAUDE_CODE_TMPDIR, sandboxed commands silently get a temp directory shared by every
 * session on the machine, where trials find each other's files (measured with Claude Code 2.1.357).
 */
const MAX_TEMP_DIR_LENGTH = 32;

/**
 * How long after its answer the agent may go on by itself. Claude Code stays until every background
 * command has ended, to tell the agent of it, and a `flamingo dev` left running never ends.
 */
const QUIET_AFTER_ANSWER_MS = 30_000;

/**
 * Claude Code, headless, as someone who just installed it: none of this machine's instructions,
 * skills, hooks, plugins or MCP servers. Its commands are confined to the workspace and to
 * servers on this machine, and whatever its permissions do not allow is refused, not asked.
 */
export async function runClaude(run: AgentRun): Promise<Transcript> {
  const { workspace, surface } = run;
  if (workspace.tempDir.length > MAX_TEMP_DIR_LENGTH) {
    throw new Error(`Claude Code would ignore the temp directory ${workspace.tempDir}: it is over ${MAX_TEMP_DIR_LENGTH} characters`);
  }
  const settingsFile = join(workspace.stateDir, "claude-settings.json");
  const mcpFile = join(workspace.stateDir, "claude-mcp.json");
  await writeFile(
    settingsFile,
    JSON.stringify({
      permissions: { allow: [...TOOLS, "mcp__flamingo"], deny: [`Read(/${REPO_ROOT}**)`] },
      sandbox: {
        enabled: true,
        autoAllowBashIfSandboxed: true,
        allowUnsandboxedCommands: false,
        // Otherwise the sandbox keeps `git clone` from writing the clone's own .git/config.
        allowNewRepositories: true,
        network: { allowLocalBinding: true, allowedDomains: ["127.0.0.1", "localhost"] },
        filesystem: { allowWrite: [workspace.stateDir, workspace.tempDir], denyRead: [REPO_ROOT] },
      },
    }),
  );
  const flamingo = {
    type: "http",
    url: workspace.mcp.url,
    headers: { Authorization: `Bearer ${workspace.mcp.token}` },
  };
  await writeFile(mcpFile, JSON.stringify({ mcpServers: surface === "mcp" ? { flamingo } : {} }));

  const started = Date.now();
  // A process group of its own, so that a trial out of time ends with everything it is running.
  const child = spawn(
    "claude",
    [
      "--print",
      ...["--model", run.model],
      ...["--output-format", "stream-json", "--verbose"],
      ...["--setting-sources", ""],
      ...["--settings", settingsFile],
      ...["--strict-mcp-config", "--mcp-config", mcpFile],
      ...["--tools", TOOLS.join(",")],
      ...["--permission-mode", "dontAsk"],
      ...["--max-budget-usd", String(run.maxCostUsd)],
      "--disable-slash-commands",
      "--no-session-persistence",
    ],
    {
      cwd: workspace.projectDir,
      env: { ...workspace.env, CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", CLAUDE_CODE_TMPDIR: workspace.tempDir },
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    },
  );
  const endGroup = () => {
    try {
      process.kill(-child.pid!, "SIGKILL");
    } catch {
      // Nothing of it is left.
    }
  };
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    endGroup();
  }, run.timeoutMs);

  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
  const exited = new Promise<void>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", () => resolve());
  });
  // Awaited below; until then a failed start (no `claude` on PATH) must not count as unhandled.
  exited.catch(() => {});
  child.stdin.on("error", () => {});
  child.stdin.end(run.prompt);

  const events: ClaudeEvent[] = [];
  let answered: number | undefined;
  let quiet: ReturnType<typeof setTimeout> | undefined;
  try {
    for await (const line of createInterface({ input: child.stdout })) {
      if (!line.trim()) continue;
      const event = JSON.parse(line) as ClaudeEvent;
      events.push(event);
      if (event.type === "result") {
        answered = Date.now();
        clearTimeout(quiet);
        quiet = setTimeout(endGroup, QUIET_AFTER_ANSWER_MS);
      } else if (startsTurn(event)) {
        answered = undefined;
        clearTimeout(quiet);
      }
    }
    await exited;
  } finally {
    clearTimeout(timer);
    clearTimeout(quiet);
    endGroup();
    await rm(claudeProjectDir(workspace.projectDir), { recursive: true, force: true });
  }

  const transcript = readClaudeEvents(events, (answered ?? Date.now()) - started);
  if (timedOut && answered === undefined) return { ...transcript, ending: "timeout", reason: `Stopped after ${run.timeoutMs / 1000} s` };
  const died = !events.some(({ type }) => type === "result");
  if (died && stderr.trim()) return { ...transcript, reason: stderr.trim().slice(-500) };
  return transcript;
}

/** After an answer: a background command ended, and the agent goes on. */
function startsTurn(event: ClaudeEvent): boolean {
  return event.type === "assistant" || (event.type === "system" && event.subtype === "init");
}

/** Where Claude Code puts tool results too long for the conversation, even when it keeps no session. */
function claudeProjectDir(cwd: string): string {
  return join(homedir(), ".claude/projects", cwd.replaceAll(/[^A-Za-z0-9]/g, "-"));
}

interface ContentBlock {
  type: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  tool_use_id?: string;
  content?: string | Array<{ type: string; text?: string }>;
  is_error?: boolean;
}

/** The lines of `--output-format stream-json` that matter here. */
export interface ClaudeEvent {
  type: string;
  subtype?: string;
  model?: string;
  message?: { content?: string | ContentBlock[] };
  is_error?: boolean;
  result?: string;
  total_cost_usd?: number;
  usage?: { output_tokens?: number };
}

export function readClaudeEvents(events: readonly ClaudeEvent[], durationMs: number): Transcript {
  const calls = new Map<string, ToolCall>();
  let model = "unknown";
  let result: ClaudeEvent | undefined;
  for (const event of events) {
    if (event.type === "system" && event.subtype === "init") model = event.model ?? model;
    if (event.type === "result") result = event;
    if (!Array.isArray(event.message?.content)) continue;
    for (const block of event.message.content) {
      if (block.type === "tool_use" && block.id) {
        calls.set(block.id, { tool: block.name ?? "unknown", input: block.input ?? {}, output: "", failed: false });
      }
      const call = block.type === "tool_result" ? calls.get(block.tool_use_id ?? "") : undefined;
      if (call) {
        call.output =
          typeof block.content === "string" ? block.content : (block.content ?? []).map((part) => part.text ?? `[${part.type}]`).join("\n");
        call.failed = block.is_error === true;
      }
    }
  }
  return {
    model,
    ...endingOf(result),
    answer: result?.result ?? "",
    toolCalls: [...calls.values()],
    costUsd: result?.total_cost_usd ?? 0,
    outputTokens: result?.usage?.output_tokens ?? 0,
    durationMs,
  };
}

function endingOf(result: ClaudeEvent | undefined): Pick<Transcript, "ending" | "reason"> {
  if (!result) return { ending: "error", reason: "Claude Code exited without a result" };
  if (result.subtype === "error_max_budget_usd") return { ending: "budget", reason: "Reached the cost limit" };
  if (result.subtype !== "success" || result.is_error) {
    return { ending: "error", reason: result.result || result.subtype || "unknown error" };
  }
  return { ending: "completed" };
}
