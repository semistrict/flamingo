import type { ComponentProps } from "react";
import type { FlamingoError } from "@flamingo/client";
import { classNames } from "../class-names.ts";

/** What `useLive()`, `useLiveAll()` and `useWatch()` give. */
export interface Followed {
  loading: boolean;
  error: FlamingoError | null;
  status?: string;
  fromCache?: boolean;
}

export interface LiveStatusProps extends Omit<ComponentProps<"span">, "children"> {
  /** What the page follows. Of several, it shows the one that is worst off. */
  of: Followed | readonly Followed[];
}

/** Whether what the page shows is what there is now: `<LiveStatus of={tasks} />`. */
export function LiveStatus({ of, className, ...props }: LiveStatusProps) {
  const all = Array.isArray(of) ? (of as readonly Followed[]) : [of as Followed];
  const states = all.map(stateOf);
  const state = WORST_FIRST.find((state) => states.includes(state)) ?? "live";
  const error = all.find(({ error }) => error)?.error;
  return (
    <span role="status" title={error?.message} {...props} data-status={state} className={classNames("fl-live-status", className)}>
      {WORDS[state]}
    </span>
  );
}

const WORDS = { error: "Not in sync", reconnecting: "Reconnecting…", connecting: "Connecting…", syncing: "Syncing…", live: "Live" } as const;
type State = keyof typeof WORDS;
const WORST_FIRST = Object.keys(WORDS) as State[];

function stateOf({ loading, error, status, fromCache }: Followed): State {
  if (error || status === "error") return "error";
  if (status === "reconnecting") return "reconnecting";
  if (loading) return "connecting";
  // The last visit's records, until the server has said what changed since.
  return fromCache ? "syncing" : "live";
}
