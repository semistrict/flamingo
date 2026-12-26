// How the board writes what it stores, and reads what people type.
import type { MessageFilter, When } from "@/bindings/board";

/** What the board calls its emoji, and what they look like. */
export const EMOJI: Record<string, string> = {
  thumbs_up: "👍", thumbs_down: "👎", heart: "❤️", tada: "🎉", eyes: "👀",
  rocket: "🚀", white_check_mark: "✅", smile: "😄", confused: "😕",
};

export const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function dayOf(iso: string, now: number) {
  const date = new Date(iso);
  if (date.toDateString() === new Date(now).toDateString()) return "today";
  if (date.toDateString() === new Date(now - 86_400_000).toDateString()) return "yesterday";
  return date.toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" }).toLowerCase();
}

/** "status=open area=ui" as labels, and back. */
export function parseLabels(text: string): Record<string, string> {
  const parts = text.split(/[\s,]+/).filter(Boolean);
  return Object.fromEntries(
    parts.map((part) => {
      const [key = "", value = ""] = part.split(/=(.*)/);
      return [key, value];
    }),
  );
}
export const writeLabels = (labels: Record<string, string>) => Object.entries(labels).map((label) => label.join("=")).join(" ");

/** "status=open @ana upload" as BOARD's filter: labels, an author, and words. */
export function parseFind(text: string): MessageFilter {
  const labels: Record<string, string | null> = {};
  const filter: MessageFilter = { labels };
  const words: string[] = [];
  for (const part of text.trim().split(/\s+/)) {
    const [, label, value] = /^([a-z0-9][a-z0-9_.-]*)=(.*)$/.exec(part) ?? [];
    if (label) labels[label] = !value || value === "*" ? null : value;
    else if (part.startsWith("@")) filter.by = part.slice(1);
    else words.push(part);
  }
  if (words.length) filter.text = words.join(" ");
  return filter;
}

/** "10m" is in a while, "every 1d" again and again, anything else a date and time. */
export function parseWhen(text: string): When {
  const [, every, times] = /^every\s+(\d+[smhd])(?:\s+x(\d+))?$/.exec(text) ?? [];
  if (every) return { every, ...(times ? { times: Number(times) } : {}) };
  if (/^\d+[smhd]$/.test(text)) return { in: text };
  const at = new Date(text);
  return { at: Number.isNaN(at.getTime()) ? text : at.toISOString() };
}
