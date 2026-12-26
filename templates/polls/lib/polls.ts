import { useEnv, useWatch } from "flamingo/react";
import type Polls from "@/bindings/polls";
import type { PollSummary } from "@/bindings/polls";

/**
 * The POLLS binding, the only way to the polls: flamingo.rules locks their collections, for these
 * pages as for agents.
 */
export function usePollsBinding() {
  return useEnv<{ POLLS: Polls }>().POLLS;
}

/** Every poll as the viewer may see it: POLLS pushes the list now and after every change, whoever makes it. */
export function usePolls() {
  const POLLS = usePollsBinding();
  return useWatch<PollSummary[]>("polls", (push) => {
    if (!POLLS) throw new Error("the POLLS binding is not here. It runs on a deployed site, for members of its organization.");
    return POLLS.watch(push);
  });
}
