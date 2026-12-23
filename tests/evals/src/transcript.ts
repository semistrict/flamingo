import { isErrorCode, type ErrorCode } from "@flamingo/protocol";

/** One tool call an agent made, and what came back. */
export interface ToolCall {
  tool: string;
  input: Record<string, unknown>;
  output: string;
  failed: boolean;
}

/** How an agent's run ended: by its own account, or cut off. `error` is the agent's or its provider's failure, not the task's. */
export type Ending = "completed" | "timeout" | "budget" | "error";

/** What an agent did in one trial, in the same shape whichever agent it was. */
export interface Transcript {
  model: string;
  ending: Ending;
  /** Why it ended, when it did not complete. */
  reason?: string;
  answer: string;
  toolCalls: ToolCall[];
  costUsd: number;
  outputTokens: number;
  durationMs: number;
}

const ENVELOPE_CODE = /"code":\s*"([A-Z_]+)"/;
/** The CLI's own format: `CODE: message` on a line of its own. */
const CLI_CODE = /^([A-Z_]+): /m;

/**
 * The Flamingo error a tool call ran into. Codes in the output of a call that succeeded (a site's
 * log, a document about errors) are not errors of this call.
 */
export function flamingoError(call: ToolCall): ErrorCode | undefined {
  if (!call.failed) return undefined;
  const code = ENVELOPE_CODE.exec(call.output)?.[1] ?? CLI_CODE.exec(call.output)?.[1];
  return isErrorCode(code) ? code : undefined;
}
