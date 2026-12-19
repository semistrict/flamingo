import { slugifyMentionHandle } from "@flamingo/protocol";

const AVATAR_PALETTE = [
  "var(--primary, #f472b6)",
  "var(--chart-2, #38bdf8)",
  "var(--chart-5, #34d399)",
  "var(--chart-3, #fbbf24)",
  "var(--chart-4, #a78bfa)",
  "var(--chart-6, #818cf8)",
];

export interface CommentAuthorData {
  id?: string;
  name?: string;
  handle?: string;
  type?: string;
  isOwner?: boolean;
  agentName?: string;
  agentHandle?: string;
}

export function colorForId(id: string): string {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return AVATAR_PALETTE[Math.abs(h) % AVATAR_PALETTE.length]!;
}

export function initialsFor(name: string): string {
  const clean = name.trim();
  if (!clean) return "?";
  const parts = clean.split(/[\s._-]+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0]![0]! + parts[parts.length - 1]![0]!).toUpperCase();
  return clean.slice(0, 2).toUpperCase();
}

export function extractMentions(body: string): string[] {
  const found = new Set<string>();
  const re = /(?:^|[\s(])@([a-zA-Z0-9][a-zA-Z0-9_.-]{0,47})/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) {
    found.add(slugifyMentionHandle(m[1]!));
  }
  return [...found];
}

export function relativeTime(iso?: string): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const diff = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diff < 45) return "now";
  if (diff < 3600) return `${Math.floor(diff / 60)}m`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h`;
  if (diff < 86400 * 14) return `${Math.floor(diff / 86400)}d`;
  return new Date(ts).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}
