import type { RecordEnvelope } from "@flamingo/protocol";
import type { LiveQueryStatus } from "./types.ts";

const ASSET_REFRESH_LEAD_MS = 120_000;
const ASSET_REFRESH_MIN_INTERVAL_MS = 15_000;
const MAX_ASSET_WALK_DEPTH = 12;
const MAX_TIMEOUT_MS = 0x7fffffff;

/**
 * Return the earliest valid `expiresAt` epoch millisecond across all hydrated `$asset` markers in
 * `records`, or `null` if none carry a valid `expiresAt`.
 */
export function earliestAssetExpiryMs(records: readonly RecordEnvelope<object>[]): number | null {
  let earliest: number | null = null;
  const seen = new WeakSet<object>();

  const walk = (value: unknown, depth: number): void => {
    if (value === null || typeof value !== "object" || depth > MAX_ASSET_WALK_DEPTH) return;
    if (seen.has(value)) return;
    seen.add(value);

    if (Array.isArray(value)) {
      for (const item of value) {
        walk(item, depth + 1);
      }
      return;
    }

    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return;

    const obj = value as Record<string, unknown>;
    if (
      typeof obj.$asset === "string" &&
      typeof obj.url === "string" &&
      typeof obj.expiresAt === "string"
    ) {
      const parsed = Date.parse(obj.expiresAt);
      if (Number.isFinite(parsed)) {
        earliest = earliest === null ? parsed : Math.min(earliest, parsed);
      }
      return;
    }

    for (const child of Object.values(obj)) {
      walk(child, depth + 1);
    }
  };

  for (const record of records) {
    walk(record.data, 0);
  }
  return earliest;
}

function isDocumentHidden(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}

export interface AssetRefreshDeps {
  isClosed: () => boolean;
  getStatus: () => LiveQueryStatus;
  getRecords: () => readonly RecordEnvelope<object>[];
  onRefresh: () => void;
}

export interface AssetRefreshController {
  reset(): void;
  sync(): void;
  dispose(): void;
}

/**
 * Tracks earliest `$asset` URL expiry across live-query records and schedules a reconnect before
 * expiry, pausing while the document is hidden and refreshing immediately when visible again.
 */
export function createAssetRefreshController(deps: AssetRefreshDeps): AssetRefreshController {
  let assetRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  let earliestAssetExpiry: number | null = null;
  let lastAssetRefreshAt: number | null = null;

  const clearTimer = () => {
    if (assetRefreshTimer !== null) {
      clearTimeout(assetRefreshTimer);
      assetRefreshTimer = null;
    }
  };

  const reset = () => {
    earliestAssetExpiry = null;
    clearTimer();
  };

  const minBackoffRemainingMs = (now: number): number =>
    lastAssetRefreshAt === null
      ? 0
      : Math.max(0, lastAssetRefreshAt + ASSET_REFRESH_MIN_INTERVAL_MS - now);

  const triggerRefresh = () => {
    if (deps.isClosed() || deps.getStatus() !== "live" || isDocumentHidden()) return;
    clearTimer();
    lastAssetRefreshAt = Date.now();
    deps.onRefresh();
  };

  const scheduleRefresh = (allowImmediate = false) => {
    clearTimer();
    if (deps.isClosed() || deps.getStatus() !== "live" || earliestAssetExpiry === null || isDocumentHidden()) {
      return;
    }

    const now = Date.now();
    const minBackoffRemaining = minBackoffRemainingMs(now);
    const leadRemaining = earliestAssetExpiry - ASSET_REFRESH_LEAD_MS - now;

    if (allowImmediate && leadRemaining <= 0 && minBackoffRemaining <= 0) {
      triggerRefresh();
      return;
    }

    const delay = Math.max(minBackoffRemaining, leadRemaining, 0);
    const fireAt = now + delay;
    const arm = () => {
      const remaining = Math.max(0, fireAt - Date.now());
      assetRefreshTimer = setTimeout(() => {
        assetRefreshTimer = null;
        if (deps.isClosed() || deps.getStatus() !== "live" || isDocumentHidden()) return;
        if (Date.now() < fireAt) {
          arm();
          return;
        }
        triggerRefresh();
      }, Math.min(remaining, MAX_TIMEOUT_MS));
    };
    arm();
  };

  const sync = () => {
    if (deps.isClosed() || deps.getStatus() !== "live") {
      reset();
      return;
    }
    const nextEarliest = earliestAssetExpiryMs(deps.getRecords());
    if (nextEarliest === earliestAssetExpiry && assetRefreshTimer !== null && !isDocumentHidden()) {
      return;
    }
    earliestAssetExpiry = nextEarliest;
    scheduleRefresh(false);
  };

  const onVisibilityChange = () => {
    if (deps.isClosed()) return;
    if (isDocumentHidden()) {
      clearTimer();
      return;
    }
    if (typeof document !== "undefined" && document.visibilityState === "visible") {
      scheduleRefresh(true);
    }
  };

  const visibilityDocument =
    typeof document !== "undefined" && typeof document.addEventListener === "function"
      ? document
      : null;
  visibilityDocument?.addEventListener("visibilitychange", onVisibilityChange);

  const dispose = () => {
    reset();
    visibilityDocument?.removeEventListener("visibilitychange", onVisibilityChange);
  };

  return { reset, sync, dispose };
}
