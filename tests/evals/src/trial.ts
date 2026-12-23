import type { Agent, Surface } from "./agents/agent.ts";
import { Checklist, type CheckResult } from "./checks.ts";
import type { EvalTask } from "./task.ts";
import type { Transcript } from "./transcript.ts";
import { createWorkspace } from "./workspace.ts";
import { World } from "./world.ts";

export interface TrialOptions {
  agent: Agent;
  model: string;
  surface: Surface;
  timeoutMs: number;
  maxCostUsd: number;
}

/** `error`: the agent never got to do the job (sign-in, provider outage), which says nothing about Flamingo. */
export type Outcome = "pass" | "fail" | "error";

export interface Trial {
  task: string;
  trial: number;
  outcome: Outcome;
  checks: CheckResult[];
  transcript: Transcript;
}

/** Someone with only the CLI has to be told it exists; an MCP server introduces itself. */
const CLI_INTRODUCTION =
  "We use Flamingo for our team's sites and data. Its CLI is `npx @semistrict/flamingo`, and it is already signed in.\n\n";

/** One agent, one task, one fresh Flamingo: run the agent, then grade what it left behind. */
export async function runTrial(task: EvalTask, trial: number, options: TrialOptions): Promise<Trial> {
  const world = await World.for(task);
  try {
    const workspace = await createWorkspace(world);
    try {
      const transcript = await options.agent({
        prompt: options.surface === "cli" ? CLI_INTRODUCTION + task.prompt : task.prompt,
        surface: options.surface,
        workspace,
        model: options.model,
        timeoutMs: options.timeoutMs,
        maxCostUsd: options.maxCostUsd,
      });
      if (transcript.ending === "error") {
        return { task: task.id, trial, outcome: "error", checks: [], transcript };
      }
      const checks = new Checklist();
      await checks.check("the agent finished", () => {
        if (transcript.ending !== "completed") throw new Error(transcript.reason);
      });
      await task.grade(world, checks, transcript.answer);
      return { task: task.id, trial, outcome: checks.passed ? "pass" : "fail", checks: checks.results, transcript };
    } finally {
      await workspace.remove();
    }
  } finally {
    await world.close();
  }
}
