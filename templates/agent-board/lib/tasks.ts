import { useLive, useNow, type LiveRecord } from "flamingo/react";
import Bot from "flamingo/icons/bot";
import CircleCheck from "flamingo/icons/circle-check";
import CircleDashed from "flamingo/icons/circle-dashed";
import Lock from "flamingo/icons/lock";

export interface ChannelData {
  title?: string;
  description?: string;
}

/** A thread of a channel, as people and agents file it. */
export interface TaskData {
  title?: string;
  body?: string;
  state: "open" | "blocked" | "claimed" | "done";
  labels?: string[];
  /** The tasks that are to be done before this one. */
  dependsOn?: Reference[];
  openDepsCount?: number;
  leaseHolder?: string | null;
  leaseExpiresAt?: string | null;
  reviewApproved?: boolean;
  /** What the agent has to show for it. */
  proof?: string;
}

/** Another record, as a record has it or as the client reads it. */
export type Reference = string | { path: string } | { $ref: string };

export type Channel = LiveRecord<ChannelData>;
export type Task = LiveRecord<TaskData>;

export const COLUMNS = [
  { name: "Ready", Icon: CircleDashed, none: "Nothing to claim" },
  { name: "Blocked", Icon: Lock, none: "Nothing waits" },
  { name: "Claimed", Icon: Bot, none: "No one is at work" },
  { name: "Done", Icon: CircleCheck, none: "Nothing done yet" },
] as const;

/** The threads of every channel at once: a collection group. Components that ask for the same share it. */
export const useTasks = () => useLive<TaskData>("threads", { scope: "group", limit: 500 });

/** The column a task is in. One that waits for others is blocked until they are done. */
export function columnOf({ data: { state, openDepsCount = 0 } }: Task) {
  if (state === "done") return "Done";
  if (state === "claimed") return "Claimed";
  return state === "blocked" || openDepsCount > 0 ? "Blocked" : "Ready";
}

/** The channel's id, from "channels/dev/threads/t_101". */
export const channelOf = ({ path }: Task) => path.split("/")[1]!;

/** For how much longer a task is its agent's: `null` unless it is claimed. */
export function useLease({ data: { state, leaseExpiresAt } }: Task) {
  const left = Date.parse(leaseExpiresAt ?? "") - useNow();
  if (state !== "claimed") return null;
  // An agent that stops renewing its lease loses the task: anyone may claim it again.
  return left > 0
    ? ({ text: `${Math.ceil(left / 60_000)} min left`, variant: "info" } as const)
    : ({ text: "Lease expired, free to claim", variant: "warning" } as const);
}
