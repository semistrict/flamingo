import { useNow } from "flamingo/react";
import Bot from "flamingo/icons/bot";
import CircleCheck from "flamingo/icons/circle-check";
import CircleDashed from "flamingo/icons/circle-dashed";
import Lock from "flamingo/icons/lock";

export const COLUMNS = [
  { name: "Ready", Icon: CircleDashed, none: "Nothing to claim" },
  { name: "Blocked", Icon: Lock, none: "Nothing waits" },
  { name: "Claimed", Icon: Bot, none: "No one is at work" },
  { name: "Done", Icon: CircleCheck, none: "Nothing done yet" },
];

/** The column a task is in. One that waits for others is blocked until they are done. */
export function columnOf({ data: { state, openDepsCount } }) {
  if (state === "done") return "Done";
  if (state === "claimed") return "Claimed";
  return state === "blocked" || openDepsCount > 0 ? "Blocked" : "Ready";
}

/** The channel's id, from "channels/dev/threads/t_101". */
export const channelOf = ({ path }) => path.split("/")[1];

/** For how much longer a task is its agent's: `null` unless it is claimed. */
export function useLease({ data: { state, leaseExpiresAt } }) {
  const left = Date.parse(leaseExpiresAt) - useNow();
  if (state !== "claimed") return null;
  // An agent that stops renewing its lease loses the task: anyone may claim it again.
  return left > 0 ? { text: `${Math.ceil(left / 60_000)} min left`, variant: "info" } : { text: "Lease expired, free to claim", variant: "warning" };
}
