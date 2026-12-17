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

/** Group label for an inbox event timestamp relative to `referenceNowMs`. */
export function dayBucketLabel(ts: number, referenceNowMs: number): "Today" | "Yesterday" | "This week" | "Earlier" {
  const ref = new Date(referenceNowMs);
  const startOfToday = Date.UTC(ref.getUTCFullYear(), ref.getUTCMonth(), ref.getUTCDate());
  const dayMs = 24 * 60 * 60 * 1000;
  if (ts >= startOfToday) return "Today";
  if (ts >= startOfToday - dayMs) return "Yesterday";
  if (ts >= startOfToday - 7 * dayMs) return "This week";
  return "Earlier";
}
