import type { AgentSessionStatus } from "./types.ts";

export const THREAD_HEADER = "X-Flamingo-Thread";

export interface AgentSessionInfo {
  id: string;
  name: string;
  agent: string;
  status: AgentSessionStatus;
  createdAt: string;
  updatedAt: string;
}
