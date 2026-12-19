import { useCallback, useEffect, useRef, useState } from "react";
import type { InboxEventKind, InboxFilter, InboxQueryResponse } from "@flamingo/protocol";
import { mergeInboxLivePage, type InboxListState } from "@/components/console-ux-helpers.ts";

interface UseInboxFeedOptions {
  referenceNowMs: number;
  initialUnreadCount: number;
  liveVersion: number;
  onUnreadCountChange: (count: number) => void;
}

export function useInboxFeed({
  referenceNowMs,
  initialUnreadCount,
  liveVersion,
  onUnreadCountChange,
}: UseInboxFeedOptions) {
  const [filter, setFilter] = useState<InboxFilter>(initialUnreadCount > 0 ? "unread" : "all");
  const [databaseFilter, setDatabaseFilter] = useState<string>("");
  const [listState, setListState] = useState<InboxListState>({
    events: [],
    nextBeforeSeq: null,
    hasLoadedMore: false,
  });
  const [unreadByKind, setUnreadByKind] = useState<Partial<Record<InboxEventKind, number>> | null>(
    null,
  );
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(referenceNowMs);

  const filterRef = useRef(filter);
  filterRef.current = filter;
  const databaseFilterRef = useRef(databaseFilter);
  databaseFilterRef.current = databaseFilter;
  const prevDatabaseFilterRef = useRef(databaseFilter);
  const onUnreadCountChangeRef = useRef(onUnreadCountChange);
  onUnreadCountChangeRef.current = onUnreadCountChange;

  useEffect(() => {
    if (prevDatabaseFilterRef.current !== databaseFilter) {
      prevDatabaseFilterRef.current = databaseFilter;
      setUnreadByKind(null);
    }
  }, [databaseFilter]);

  const epochRef = useRef(0);
  const requestSeqRef = useRef(0);
  const primaryAbortRef = useRef<AbortController | null>(null);
  const liveAbortRef = useRef<AbortController | null>(null);
  const loadMoreAbortRef = useRef<AbortController | null>(null);
  const lastLiveVersionRef = useRef(liveVersion);

  const loadFirstPage = useCallback(async () => {
    const epoch = ++epochRef.current;
    const reqSeq = ++requestSeqRef.current;
    primaryAbortRef.current?.abort();
    liveAbortRef.current?.abort();
    loadMoreAbortRef.current?.abort();
    const controller = new AbortController();
    primaryAbortRef.current = controller;

    setLoading(true);
    setLoadingMore(false);
    setError(null);
    try {
      const params = new URLSearchParams({ filter, limit: "40" });
      if (databaseFilter) params.set("databaseId", databaseFilter);
      const res = await fetch(`/api/console/inbox?${params.toString()}`, {
        headers: { Accept: "application/json" },
        signal: controller.signal,
      });
      const data = (await res.json().catch(() => ({}))) as InboxQueryResponse & {
        error?: { message?: string };
      };
      if (
        controller.signal.aborted ||
        reqSeq !== requestSeqRef.current ||
        epoch !== epochRef.current
      ) {
        return;
      }
      if (!res.ok) {
        setError(data.error?.message ?? `Failed to load inbox (HTTP ${res.status})`);
        return;
      }
      setNowMs(Date.now());
      setListState({
        events: data.events ?? [],
        nextBeforeSeq: data.nextBeforeSeq ?? null,
        hasLoadedMore: false,
      });
      if (typeof data.unreadCount === "number") {
        onUnreadCountChangeRef.current(data.unreadCount);
      }
      if (data.unreadByKind && typeof data.unreadByKind === "object") {
        setUnreadByKind(data.unreadByKind);
      }
    } catch (err) {
      if (controller.signal.aborted || reqSeq !== requestSeqRef.current) return;
      setError(err instanceof Error ? err.message : "Network error");
    } finally {
      if (reqSeq === requestSeqRef.current) {
        setLoading(false);
      }
    }
  }, [filter, databaseFilter]);

  const { nextBeforeSeq } = listState;

  const loadOlderEvents = useCallback(async () => {
    if (nextBeforeSeq === null || loadingMore) return;
    const epoch = epochRef.current;
    loadMoreAbortRef.current?.abort();
    const controller = new AbortController();
    loadMoreAbortRef.current = controller;

    setLoadingMore(true);
    setError(null);
    try {
      const params = new URLSearchParams({
        filter: filterRef.current,
        limit: "40",
        beforeSeq: String(nextBeforeSeq),
      });
      if (databaseFilterRef.current) params.set("databaseId", databaseFilterRef.current);
      const res = await fetch(`/api/console/inbox?${params.toString()}`, {
        headers: { Accept: "application/json" },
        signal: controller.signal,
      });
      const data = (await res.json().catch(() => ({}))) as InboxQueryResponse & {
        error?: { message?: string };
      };
      if (controller.signal.aborted || epoch !== epochRef.current) return;
      if (!res.ok) {
        setError(data.error?.message ?? `Failed to load older inbox items (HTTP ${res.status})`);
        return;
      }
      setNowMs(Date.now());
      setListState((prev) => {
        const existingIds = new Set(prev.events.map((item) => item.id));
        const appended = (data.events ?? []).filter((item) => !existingIds.has(item.id));
        return {
          events: [...prev.events, ...appended],
          nextBeforeSeq: data.nextBeforeSeq ?? null,
          hasLoadedMore: true,
        };
      });
      if (typeof data.unreadCount === "number") {
        onUnreadCountChangeRef.current(data.unreadCount);
      }
      if (data.unreadByKind && typeof data.unreadByKind === "object") {
        setUnreadByKind(data.unreadByKind);
      }
    } catch (err) {
      if (controller.signal.aborted || epoch !== epochRef.current) return;
      setError(err instanceof Error ? err.message : "Network error");
    } finally {
      if (epoch === epochRef.current) {
        setLoadingMore(false);
      }
    }
  }, [nextBeforeSeq, loadingMore]);

  useEffect(() => {
    void loadFirstPage();
    return () => {
      primaryAbortRef.current?.abort();
      liveAbortRef.current?.abort();
      loadMoreAbortRef.current?.abort();
    };
  }, [loadFirstPage]);

  // Refresh smoothly when the live watcher reports newly arrived events, without
  // re-running on filter changes or collapsing loaded pagination.
  useEffect(() => {
    if (liveVersion === 0 || liveVersion === lastLiveVersionRef.current) return;
    lastLiveVersionRef.current = liveVersion;

    const epoch = epochRef.current;
    liveAbortRef.current?.abort();
    const controller = new AbortController();
    liveAbortRef.current = controller;

    void (async () => {
      try {
        const params = new URLSearchParams({ filter: filterRef.current, limit: "40" });
        if (databaseFilterRef.current) params.set("databaseId", databaseFilterRef.current);
        const res = await fetch(`/api/console/inbox?${params.toString()}`, {
          headers: { Accept: "application/json" },
          signal: controller.signal,
        });
        const data = (await res.json().catch(() => ({}))) as InboxQueryResponse & {
          error?: { message?: string };
        };
        if (controller.signal.aborted || epoch !== epochRef.current || !res.ok) return;
        setNowMs(Date.now());
        setListState((prev) =>
          mergeInboxLivePage(
            prev.events,
            prev.nextBeforeSeq,
            data.events ?? [],
            data.nextBeforeSeq ?? null,
            prev.hasLoadedMore,
          ),
        );
        if (typeof data.unreadCount === "number") {
          onUnreadCountChangeRef.current(data.unreadCount);
        }
        if (data.unreadByKind && typeof data.unreadByKind === "object") {
          setUnreadByKind(data.unreadByKind);
        }
      } catch {
        // Ignore aborted or transient background refresh errors.
      }
    })();
  }, [liveVersion]);

  return {
    filter,
    setFilter,
    databaseFilter,
    setDatabaseFilter,
    listState,
    setListState,
    unreadByKind,
    setUnreadByKind,
    loading,
    loadingMore,
    error,
    setError,
    nowMs,
    filterRef,
    databaseFilterRef,
    onUnreadCountChangeRef,
    loadFirstPage,
    loadOlderEvents,
  };
}
