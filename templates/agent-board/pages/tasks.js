export const COLUMNS = ["Ready", "Blocked", "Claimed", "Done"];

/** The column a task is in. One that waits for others is blocked until they are done. */
export function columnOf({ data: { state, openDepsCount } }) {
  if (state === "done") return "Done";
  if (state === "claimed") return "Claimed";
  return openDepsCount > 0 ? "Blocked" : "Ready";
}

/** The channel's id, from "channels/dev/threads/t_101". */
export const channelOf = ({ path }) => path.split("/")[1];
