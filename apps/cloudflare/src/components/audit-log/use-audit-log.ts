import { useCallback, useEffect, useRef, useState } from "react";
import type { AuditLogEntry, AuditLogQueryResponse } from "@flamingo/protocol";
import { resolveAuditDateRange, type AuditDatePreset } from "@/lib/audit-export.ts";

interface UseAuditLogOptions {
  scope: "org" | "database";
  databaseId?: string;
  liveVersion?: number;
}

export function useAuditLog({ scope, databaseId, liveVersion }: UseAuditLogOptions) {
  const [entries, setEntries] = useState<AuditLogEntry[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [actionFilter, setActionFilter] = useState<string>("");
  const [datePreset, setDatePreset] = useState<AuditDatePreset>("all");
  const [customSince, setCustomSince] = useState<string>("");
  const [customUntil, setCustomUntil] = useState<string>("");
  const [actorInput, setActorInput] = useState<string>("");
  const [actorFilter, setActorFilter] = useState<string>("");
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const loadMoreAbortRef = useRef<AbortController | null>(null);
  const hasPaginatedRef = useRef(false);
  const lastLiveVersionRef = useRef(liveVersion ?? 0);

  useEffect(() => {
    const timer = setTimeout(() => {
      setActorFilter(actorInput.trim());
    }, 250);
    return () => clearTimeout(timer);
  }, [actorInput]);

  const fetchEntries = useCallback(
    async (opts: { cursor?: string | null; append?: boolean; silent?: boolean } = {}) => {
      const targetAbortRef = opts.append ? loadMoreAbortRef : abortControllerRef;
      targetAbortRef.current?.abort();
      const controller = new AbortController();
      targetAbortRef.current = controller;

      if (opts.append) setLoadingMore(true);
      else if (!opts.silent) setLoading(true);
      setError(null);

      try {
        const params = new URLSearchParams({ limit: "40" });
        if (actionFilter) params.set("action", actionFilter);
        if (actorFilter) params.set("actorId", actorFilter);
        const dateRange = resolveAuditDateRange(datePreset, {
          sinceDate: customSince,
          untilDate: customUntil,
        });
        if (dateRange.since) params.set("since", dateRange.since);
        if (dateRange.until) params.set("until", dateRange.until);
        if (opts.cursor) params.set("cursor", opts.cursor);
        const basePath =
          scope === "database" && databaseId
            ? `/api/console/databases/${encodeURIComponent(databaseId)}/audit-log`
            : "/api/console/audit-log";
        const res = await fetch(`${basePath}?${params.toString()}`, {
          signal: controller.signal,
        });
        const data = (await res.json().catch(() => ({}))) as AuditLogQueryResponse & {
          error?: { message?: string };
        };
        if (controller.signal.aborted) return;
        if (!res.ok) {
          setError(data.error?.message ?? `Failed to load audit log (HTTP ${res.status})`);
          return;
        }
        const incoming = data.entries ?? [];
        if (opts.append) {
          hasPaginatedRef.current = true;
          setEntries((prev) => {
            const seen = new Set(prev.map((e) => e.id));
            return [...prev, ...incoming.filter((e) => !seen.has(e.id))];
          });
          setNextCursor(data.nextCursor ?? null);
        } else if (opts.silent && hasPaginatedRef.current) {
          setEntries((prev) => {
            const seen = new Set(incoming.map((e) => e.id));
            return [...incoming, ...prev.filter((e) => !seen.has(e.id))];
          });
        } else {
          hasPaginatedRef.current = false;
          setEntries(incoming);
          setNextCursor(data.nextCursor ?? null);
        }
      } catch (err) {
        if (controller.signal.aborted) return;
        if (err instanceof DOMException && err.name === "AbortError") return;
        setError(err instanceof Error ? err.message : "Network error");
      } finally {
        if (targetAbortRef.current === controller) {
          targetAbortRef.current = null;
        }
        if (!controller.signal.aborted) {
          if (opts.append) setLoadingMore(false);
          else setLoading(false);
        }
      }
    },
    [scope, databaseId, actionFilter, actorFilter, datePreset, customSince, customUntil],
  );

  useEffect(() => {
    hasPaginatedRef.current = false;
    loadMoreAbortRef.current?.abort();
    loadMoreAbortRef.current = null;
    setLoadingMore(false);
    void fetchEntries();
    return () => {
      abortControllerRef.current?.abort();
      loadMoreAbortRef.current?.abort();
    };
  }, [fetchEntries]);

  useEffect(() => {
    const version = liveVersion ?? 0;
    if (version === 0) {
      lastLiveVersionRef.current = 0;
      return;
    }
    if (version === lastLiveVersionRef.current) return;
    lastLiveVersionRef.current = version;
    const timer = setTimeout(() => {
      void fetchEntries({ silent: true });
    }, 150);
    return () => clearTimeout(timer);
  }, [liveVersion, fetchEntries]);

  useEffect(() => {
    if (scope !== "org" || typeof window === "undefined") return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const onOrgChanged = (ev: Event) => {
      const detail = (ev as CustomEvent<{ areas?: string[] }>).detail;
      if (Array.isArray(detail?.areas) && !detail.areas.includes("audit")) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        void fetchEntries({ silent: true });
      }, 150);
    };
    window.addEventListener("flamingo:org-changed", onOrgChanged);
    return () => {
      window.removeEventListener("flamingo:org-changed", onOrgChanged);
      if (timer) clearTimeout(timer);
    };
  }, [scope, fetchEntries]);

  const clearActorFilter = useCallback(() => {
    setActorInput("");
    setActorFilter("");
  }, []);

  return {
    entries,
    nextCursor,
    actionFilter,
    setActionFilter,
    datePreset,
    setDatePreset,
    customSince,
    setCustomSince,
    customUntil,
    setCustomUntil,
    actorInput,
    setActorInput,
    clearActorFilter,
    loading,
    loadingMore,
    error,
    hasActiveFilters: Boolean(actionFilter || actorFilter || datePreset !== "all"),
    hasMoreEntries: Boolean(nextCursor),
    fetchEntries,
  };
}
