// How the board writes what it stores, and reads what people type.

/** What the board calls its emoji, and what they look like. */
export const EMOJI = {
  thumbs_up: "👍", thumbs_down: "👎", heart: "❤️", tada: "🎉", eyes: "👀",
  rocket: "🚀", white_check_mark: "✅", smile: "😄", confused: "😕",
};

export const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function dayOf(iso, now) {
  const date = new Date(iso);
  if (date.toDateString() === new Date(now).toDateString()) return "today";
  if (date.toDateString() === new Date(now - 86_400_000).toDateString()) return "yesterday";
  return date.toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" }).toLowerCase();
}

/** "status=open area=ui" as labels, and back. */
export function parseLabels(text) {
  const parts = text.split(/[\s,]+/).filter(Boolean);
  return Object.fromEntries(parts.map((part) => /^([^=]*)=?(.*)$/.exec(part).slice(1)));
}
export const writeLabels = (labels) => Object.entries(labels).map((label) => label.join("=")).join(" ");

/** "status=open @ana upload" as BOARD's filter: labels, an author, and words. */
export function parseFind(text) {
  const filter = { labels: {} };
  const words = [];
  for (const part of text.trim().split(/\s+/)) {
    const label = /^([a-z0-9][a-z0-9_.-]*)=(.*)$/.exec(part);
    if (label) filter.labels[label[1]] = label[2] === "" || label[2] === "*" ? null : label[2];
    else if (part.startsWith("@")) filter.by = part.slice(1);
    else words.push(part);
  }
  if (words.length) filter.text = words.join(" ");
  return filter;
}

/** "10m" is in a while, "every 1d" again and again, anything else a date and time. */
export function parseWhen(text) {
  const every = /^every\s+(\d+[smhd])(?:\s+x(\d+))?$/.exec(text);
  if (every) return { every: every[1], ...(every[2] ? { times: Number(every[2]) } : {}) };
  if (/^\d+[smhd]$/.test(text)) return { in: text };
  const at = new Date(text);
  return { at: Number.isNaN(at.getTime()) ? text : at.toISOString() };
}
