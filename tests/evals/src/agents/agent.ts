import type { Transcript } from "../transcript.ts";
import type { Workspace } from "../workspace.ts";

/** How an agent reaches Flamingo: its MCP server (whose instructions also point to the CLI), or the CLI alone. */
export const SURFACES = ["mcp", "cli"] as const;
export type Surface = (typeof SURFACES)[number];

export interface AgentRun {
  prompt: string;
  surface: Surface;
  workspace: Workspace;
  model: string;
  timeoutMs: number;
  maxCostUsd: number;
}

/** A coding agent run headless on this machine. Another agent is another function of this type. */
export type Agent = (run: AgentRun) => Promise<Transcript>;
