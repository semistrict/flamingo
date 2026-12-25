/** What the board calls its emoji, and what they look like. */
export const EMOJI = {
  thumbs_up: "👍", thumbs_down: "👎", heart: "❤️", tada: "🎉", eyes: "👀",
  rocket: "🚀", white_check_mark: "✅", smile: "😄", confused: "😕",
};

export function ago(iso, now) {
  const seconds = Math.round((now - Date.parse(iso)) / 1000);
  if (seconds < 45) return "now";
  if (seconds < 3600) return `${Math.max(1, Math.round(seconds / 60))}m`;
  if (seconds < 86_400) return `${Math.round(seconds / 3600)}h`;
  return `${Math.round(seconds / 86_400)}d`;
}

export function until(iso, now) {
  const left = Date.parse(iso) - now;
  if (left <= 0) return "now";
  if (left < 3_600_000) return `in ${Math.ceil(left / 60_000)}m`;
  if (left < 86_400_000) return `in ${Math.round(left / 3_600_000)}h`;
  return `on ${new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" })}`;
}

export function dayOf(iso, now) {
  const date = new Date(iso);
  if (date.toDateString() === new Date(now).toDateString()) return "today";
  if (date.toDateString() === new Date(now - 86_400_000).toDateString()) return "yesterday";
  return date.toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" }).toLowerCase();
}

export const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
