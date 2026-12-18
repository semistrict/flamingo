import type { AuditActor } from "@flamingo/protocol";

/**
 * Hydration-safe relative timestamp formatter (uses an explicit `referenceNowMs`
 * captured on load/update instead of calling `Date.now()` during SSR).
 */
export function formatRelativeTime(iso: string | null | undefined, referenceNowMs: number): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return "";
  const diffSec = Math.max(0, Math.floor((referenceNowMs - ts) / 1000));
  if (diffSec < 45) return "just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 7) return `${diffDay}d ago`;
  const diffWeek = Math.floor(diffDay / 7);
  if (diffWeek < 5) return `${diffWeek}w ago`;
  return iso.slice(0, 10);
}

/** Human-readable actor label for cards and inbox items. */
export function formatActorLabel(
  actor: AuditActor | null | undefined,
  currentUserId?: string | null,
): { label: string; isAgent: boolean } | null {
  if (!actor) return null;
  if (actor.agentName) {
    return { label: actor.agentName, isAgent: true };
  }
  if (actor.type === "agent") {
    return { label: actor.name ?? actor.id ?? "Agent", isAgent: true };
  }
  if (actor.id && currentUserId && actor.id === currentUserId) {
    return { label: "You", isAgent: false };
  }
  if (actor.name) {
    return { label: actor.name, isAgent: false };
  }
  if (actor.id) {
    return { label: actor.id, isAgent: false };
  }
  return null;
}

/**
 * Group label for an inbox event timestamp relative to `referenceNowMs`,
 * bucketed by local calendar midnight (DST-safe and hydration-safe; pass
 * `tzOffsetMinutes` matching `Date.prototype.getTimezoneOffset()` for
 * deterministic timezone testing).
 */
export function dayBucketLabel(
  ts: number,
  referenceNowMs: number,
  tzOffsetMinutes?: number,
): "Today" | "Yesterday" | "This week" | "Earlier" {
  let startOfToday: number;
  let startOfYesterday: number;
  let startOfThisWeek: number;

  if (tzOffsetMinutes !== undefined) {
    const offsetMs = tzOffsetMinutes * 60_000;
    const shifted = new Date(referenceNowMs - offsetMs);
    const year = shifted.getUTCFullYear();
    const month = shifted.getUTCMonth();
    const day = shifted.getUTCDate();
    startOfToday = Date.UTC(year, month, day) + offsetMs;
    startOfYesterday = Date.UTC(year, month, day - 1) + offsetMs;
    startOfThisWeek = Date.UTC(year, month, day - 7) + offsetMs;
  } else {
    const ref = new Date(referenceNowMs);
    const year = ref.getFullYear();
    const month = ref.getMonth();
    const day = ref.getDate();
    startOfToday = new Date(year, month, day).getTime();
    startOfYesterday = new Date(year, month, day - 1).getTime();
    startOfThisWeek = new Date(year, month, day - 7).getTime();
  }

  if (ts >= startOfToday) return "Today";
  if (ts >= startOfYesterday) return "Yesterday";
  if (ts >= startOfThisWeek) return "This week";
  return "Earlier";
}
