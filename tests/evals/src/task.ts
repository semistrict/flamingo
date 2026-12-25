import type { ProjectDevUserSpec } from "@flamingo/protocol";
import type { Checklist } from "./checks.ts";
import type { World } from "./world.ts";

/**
 * A job someone would give their coding agent, and how to tell from the outside whether it was
 * done. Graders look at what the site does for its members, never at how the agent got there. The one
 * exception is which packages its pages import (`World.packages`), in tasks about choosing them.
 */
export interface EvalTask {
  /** Kebab-case; also the name of the task's site, which the prompt uses. */
  id: string;
  /** What a failure here says about Flamingo. */
  covers: string;
  /** Exactly what the agent is asked, in a user's words: no hints about Flamingo's APIs. */
  prompt: string;
  /** Members of the organization besides its owner, whom the agent acts for. */
  members?: readonly ProjectDevUserSpec[];
  /** What the site holds before the agent starts. */
  setup?(world: World): Promise<void>;
  grade(world: World, checks: Checklist, answer: string): Promise<void>;
  /**
   * The job done by hand, returning what an agent would answer. `graders.test.ts` uses it to show
   * that the grader passes once the job is done, and fails when nothing was.
   */
  solve(world: World): Promise<string>;
}
