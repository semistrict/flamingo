import { createHash } from "node:crypto";
import type { CliIo } from "../cli-command.ts";

/** Keep raw harness identifiers local. A host thread takes precedence over a nested runtime. */
export function threadContext(env: CliIo["env"]): string | undefined {
  for (const key of ["FLAMINGO_SESSION", "T3CODE_THREAD_ID", "AGENT_THREAD_ID", "CLAUDE_CODE_SESSION_ID", "GEMINI_CLI_SESSION_ID"]) {
    const value = env[key]?.trim();
    if (value) return createHash("sha256").update(JSON.stringify([key, value])).digest("hex");
  }
  return undefined;
}
