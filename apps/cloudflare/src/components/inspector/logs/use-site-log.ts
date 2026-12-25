import { useEffect, useRef, useState } from "react";
import type { LogEntry, LogLevel, LogSource, LogsQueryResponse, LogsWatchResponse } from "@flamingo/protocol";
import { withCleanup } from "@/lib/pending.ts";

export interface SiteLogFilter {
  minLevel: LogLevel | "";
  source: LogSource | "";
  search: string;
}

interface UseSiteLogOptions extends SiteLogFilter {
  siteId: string;
  /** Whether to read the log at all: only a site's owners may. */
  enabled: boolean;
  /** Whether to follow new entries as they arrive. */
  live: boolean;
}

async function fetchJson<T>(url: string, signal: AbortSignal): Promise<T> {
  const res = await fetch(url, { signal, headers: { Accept: "application/json" } });
  const data = (await res.json().catch(() => ({}))) as { error?: { message?: string } } & T;
  if (!res.ok) throw new Error(data.error?.message ?? `Request failed (${res.status})`);
  return data;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** A site's log for its owners: console output and errors, and failed requests and outside API calls. */
export function useSiteLog({ siteId, enabled, live, minLevel, source, search }: UseSiteLogOptions) {
  const base = `/api/console/sites/${encodeURIComponent(siteId)}/logs`;
  const [entries, setEntries] = useState<LogEntry[]>([]);
  const [lastSeq, setLastSeq] = useState<number | null>(null);
  const [nextBeforeSeq, setNextBeforeSeq] = useState<number | null>(null);
  const [loading, setLoading] = useState(enabled);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const olderControllerRef = useRef<AbortController | null>(null);

  const filterParams = () => {
    const params = new URLSearchParams();
    if (minLevel) params.set("minLevel", minLevel);
    if (source) params.set("source", source);
    return params;
  };

  const readPage = (signal: AbortSignal, beforeSeq?: number) => {
    const params = filterParams();
    if (search) params.set("search", search);
    if (beforeSeq !== undefined) params.set("beforeSeq", String(beforeSeq));
    return fetchJson<LogsQueryResponse>(`${base}?${params}`, signal);
  };

  // The newest entries, read again whenever the filter changes.
  useEffect(() => {
    setLastSeq(null);
    setError(null);
    setLoadingOlder(false);
    setLoading(enabled);
    if (!enabled) return;
    const controller = new AbortController();
    void (async () => {
      await withCleanup(async () => {
        try {
          const page = await readPage(controller.signal);
          if (controller.signal.aborted) return;
          setEntries(page.entries);
          setNextBeforeSeq(page.nextBeforeSeq);
          setLastSeq(page.lastSeq);
        } catch (err) {
          if (!controller.signal.aborted) setError(messageOf(err));
        }
      }, () => {
        if (!controller.signal.aborted) setLoading(false);
      });
    })();
    return () => {
      controller.abort();
      olderControllerRef.current?.abort();
    };
  }, [enabled, readPage]);

  // Follow new entries while live.
  useEffect(() => {
    if (!enabled || !live || lastSeq === null) return;
    const controller = new AbortController();
    void (async () => {
      let afterSeq = lastSeq;
      while (!controller.signal.aborted) {
        try {
          const params = filterParams();
          params.set("afterSeq", String(afterSeq));
          params.set("timeoutMs", "25000");
          const res = await fetchJson<LogsWatchResponse>(`${base}/watch?${params}`, controller.signal);
          if (controller.signal.aborted) return;
          afterSeq = res.lastSeq;
          setError(null);
          const needle = search.toLowerCase();
          const arrived = res.entries.filter((e) => !needle || e.message.toLowerCase().includes(needle)).reverse();
          // Following again after a pause starts from the first page, so some are here already.
          setEntries((prev) => {
            const fresh = arrived.filter((e) => e.seq > (prev[0]?.seq ?? 0));
            return fresh.length > 0 ? [...fresh, ...prev] : prev;
          });
        } catch (err) {
          if (controller.signal.aborted) return;
          setError(messageOf(err));
          await new Promise((resolve) => setTimeout(resolve, 5_000));
        }
      }
    })();
    return () => controller.abort();
  }, [base, enabled, live, lastSeq, filterParams, search]);

  async function loadOlder() {
    if (nextBeforeSeq === null) return;
    olderControllerRef.current?.abort();
    const controller = new AbortController();
    olderControllerRef.current = controller;
    setLoadingOlder(true);
    await withCleanup(async () => {
      try {
        const page = await readPage(controller.signal, nextBeforeSeq);
        if (controller.signal.aborted) return;
        setEntries((prev) => [...prev, ...page.entries]);
        setNextBeforeSeq(page.nextBeforeSeq);
      } catch (err) {
        if (!controller.signal.aborted) setError(messageOf(err));
      }
    }, () => {
      if (!controller.signal.aborted) setLoadingOlder(false);
    });
  }

  return {
    entries,
    hasOlder: nextBeforeSeq !== null,
    loading,
    loadingOlder,
    error,
    loadOlder: () => void loadOlder(),
  };
}
