import { describe, expect, it } from "vitest";
import { readClaudeEvents, type ClaudeEvent } from "./agents/claude.ts";
import { flamingoError, type ToolCall } from "./transcript.ts";

const call = (output: string, failed: boolean): ToolCall => ({ tool: "x", input: {}, output, failed });

describe("the Flamingo error a call met", () => {
  it("is read from an MCP error envelope and from the CLI's stderr", () => {
    const envelope = JSON.stringify({ error: { code: "SCAN_LIMIT_EXCEEDED", message: "…" } }, null, 2);
    expect(flamingoError(call(envelope, true))).toBe("SCAN_LIMIT_EXCEEDED");
    expect(flamingoError(call("Exit code 1\nINVALID_RULES: line 3: unexpected token\nHint: …", true))).toBe("INVALID_RULES");
  });

  it("is not one that a successful call merely shows, nor another program's", () => {
    const siteLog = JSON.stringify({ entries: [{ level: "warn", code: "RULE_DENIED" }] });
    expect(flamingoError(call(siteLog, false))).toBeUndefined();
    expect(flamingoError(call('npm error {"code": "ENOENT"}\nERROR: no such file', true))).toBeUndefined();
  });
});

describe("reading Claude Code's events", () => {
  const init: ClaudeEvent = { type: "system", subtype: "init", model: "claude-sonnet-5-6" };
  const use = (id: string): ClaudeEvent => ({
    type: "assistant",
    message: { content: [{ type: "tool_use", id, name: "Bash", input: { command: "ls" } }] },
  });
  const result = (id: string, content: string, is_error = false): ClaudeEvent => ({
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: id, content, is_error }] },
  });

  it("pairs each tool call with its own result when several run at once", () => {
    const done: ClaudeEvent = { type: "result", subtype: "success", result: "Done", total_cost_usd: 0.1, usage: { output_tokens: 9 } };
    const transcript = readClaudeEvents([init, use("a"), use("b"), result("b", "second", true), result("a", "first"), done], 5);
    expect(transcript).toMatchObject({ model: "claude-sonnet-5-6", ending: "completed", answer: "Done", costUsd: 0.1 });
    expect(transcript.toolCalls.map(({ output, failed }) => [output, failed])).toEqual([["first", false], ["second", true]]);
  });

  it("tells a trial cut short by its budget from one the provider failed", () => {
    const ended = (event: Partial<ClaudeEvent>) => readClaudeEvents([init, { type: "result", ...event }], 5).ending;
    expect(ended({ subtype: "error_max_budget_usd", is_error: true })).toBe("budget");
    // Claude Code reports a refused sign-in or a rate limit as a "success" that is an error.
    expect(ended({ subtype: "success", is_error: true, result: "API Error: 401" })).toBe("error");
    expect(readClaudeEvents([init, use("a")], 5).ending).toBe("error");
  });
});
