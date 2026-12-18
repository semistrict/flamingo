import { createInterface } from "node:readline/promises";
import { FlamingoError } from "@flamingo/protocol";
import type { CliContext, CliIo } from "./cli-command.ts";

export interface DetectedAgentEnvironment {
  /** Human-readable name sent in `X-Flamingo-Agent-Name`. */
  name: string;
  /** Environment variable that triggered detection. */
  envVar: string;
  /** True when detected via a generic CI environment rather than a coding agent harness. */
  isCi: boolean;
}

const AGENT_DETECTORS: readonly DetectedAgentEnvironment[] = [
  { envVar: "CLAUDECODE", name: "Claude Code", isCi: false },
  { envVar: "CODEX_THREAD_ID", name: "Codex", isCi: false },
  { envVar: "CURSOR_AGENT", name: "Cursor", isCi: false },
  { envVar: "OPENCODE", name: "OpenCode", isCi: false },
  { envVar: "GEMINI_CLI", name: "Gemini CLI", isCi: false },
  { envVar: "PI_CODING_AGENT", name: "Pi", isCi: false },
  { envVar: "T3CODE_THREAD_ID", name: "T3 Code", isCi: false },
  { envVar: "AMP_CURRENT_THREAD_ID", name: "Amp", isCi: false },
  { envVar: "AUGMENT_AGENT", name: "Augment", isCi: false },
  { envVar: "COPILOT_AGENT", name: "Copilot", isCi: false },
  { envVar: "AIDER", name: "Aider", isCi: false },
  { envVar: "GITHUB_ACTIONS", name: "GitHub Actions", isCi: true },
  { envVar: "CI", name: "CI", isCi: true },
];

export const AGENT_ENV_VARS: readonly string[] = AGENT_DETECTORS.map((d) => d.envVar);

function isTruthyEnv(value: string | undefined): boolean {
  if (!value) return false;
  const trimmed = value.trim().toLowerCase();
  return trimmed !== "" && trimmed !== "0" && trimmed !== "false";
}

/** Detect whether the CLI is running inside one of the 13 known coding-agent or CI harnesses. */
export function detectAgentEnvironment(
  env: Record<string, string | undefined>,
): DetectedAgentEnvironment | undefined {
  for (const detector of AGENT_DETECTORS) {
    if (isTruthyEnv(env[detector.envVar])) return detector;
  }
  return undefined;
}

/** Resolve the agent display name from `--agent`, `FLAMINGO_AGENT_NAME`, or detected agent harness. */
export function resolveAgentName(
  explicit: string | undefined,
  env: Record<string, string | undefined>,
): string | undefined {
  const fromFlag = explicit?.trim();
  if (fromFlag) return fromFlag;
  const fromEnv = env.FLAMINGO_AGENT_NAME?.trim();
  if (fromEnv) return fromEnv;
  return detectAgentEnvironment(env)?.name;
}

/** True when interactive confirmation prompts must be suppressed (agent harness, CI, or non-TTY). */
export function isNonInteractive(io: CliIo): boolean {
  if (detectAgentEnvironment(io.env)) return true;
  if (io.isInteractive !== undefined) return !io.isInteractive;
  return !process.stdin.isTTY || !process.stdout.isTTY;
}

/** Prompt the user on stderr for a yes/no confirmation on an interactive TTY. */
export async function promptConfirm(io: CliIo, promptText: string): Promise<boolean> {
  if (io.confirm) return io.confirm(promptText);
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await rl.question(`${promptText} `);
    const normalized = answer.trim().toLowerCase();
    return normalized === "y" || normalized === "yes";
  } finally {
    rl.close();
  }
}

export interface DestructiveConfirmOptions {
  /** Bypass confirmation when `--force` was explicitly passed. */
  force?: boolean;
  /** Extra metadata merged into `FlamingoError.details` on non-interactive refusal. */
  details?: Record<string, unknown>;
  /** Tailor the non-interactive recovery hint to whether `--dry-run` is supported (default `true`). */
  supportsDryRun?: boolean;
}

/**
 * Shared destructive-action confirmation guard used by both server commands and destructive
 * native workflows.
 *
 * - Returns `true` immediately when `options.force === true`.
 * - Throws `FlamingoError("INVALID_QUERY")` when running non-interactively (piped, CI, or agent harness).
 * - Otherwise prompts `Confirm <label>? [y/N]` on stderr and returns `false` (after printing `"Aborted."`) if declined.
 */
export async function confirmDestructiveAction(
  ctx: Pick<CliContext, "io">,
  label: string,
  options: DestructiveConfirmOptions = {},
): Promise<boolean> {
  if (options.force === true) return true;
  if (isNonInteractive(ctx.io)) {
    const dryRunNote = options.supportsDryRun === false ? "" : " (or preview with --dry-run)";
    throw new FlamingoError(
      "INVALID_QUERY",
      `Refusing to run destructive command '${label}' without --force in non-interactive mode.`,
      {
        details: { command: label, destructive: true, ...options.details },
        hint: `Destructive action requires --force in non-interactive mode${dryRunNote}.`,
      },
    );
  }
  const confirmed = await promptConfirm(ctx.io, `Confirm ${label}? [y/N]`);
  if (!confirmed) {
    ctx.io.stderr("Aborted.");
    return false;
  }
  return true;
}
