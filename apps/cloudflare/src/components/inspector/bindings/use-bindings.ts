import { useEffect, useRef, useState } from "react";
import type { ConsoleDatabaseBindingsResponse } from "@/api/console-databases-api.ts";
import { buildSessionHeaders } from "@/lib/session-headers.ts";
import { withCleanup } from "@/lib/pending.ts";

export function useBindings({
  databaseId,
  sessionId,
}: {
  databaseId: string;
  sessionId?: string | null;
}) {
  const [data, setData] = useState<ConsoleDatabaseBindingsResponse | null>(null);
  const [selectedName, setSelectedName] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestAbortRef = useRef<AbortController | null>(null);

  const load = async (opts?: { isRefresh?: boolean }) => {
    requestAbortRef.current?.abort();
    const controller = new AbortController();
    requestAbortRef.current = controller;
    const { signal } = controller;

    if (opts?.isRefresh) setRefreshing(true);
    else setLoading(true);
    setError(null);
    await withCleanup(async () => {
      try {
        const res = await fetch(
          `/api/console/sites/${encodeURIComponent(databaseId)}/bindings`,
          {
            signal,
            headers: buildSessionHeaders(sessionId, { Accept: "application/json" }),
          },
        );
        const body = (await res.json().catch(() => ({}))) as {
          error?: { message?: string };
        } & Partial<ConsoleDatabaseBindingsResponse>;
        if (signal.aborted) return;
        if (!res.ok) {
          setError(body.error?.message ?? `Failed to load bindings (${res.status})`);
          return;
        }
        const next: ConsoleDatabaseBindingsResponse = {
          bindings: Array.isArray(body.bindings) ? body.bindings : [],
        };
        setData(next);
        setSelectedName((prev) =>
          prev && next.bindings.some((b) => b.name === prev)
            ? prev
            : (next.bindings[0]?.name ?? null),
        );
      } catch (err) {
        if (!signal.aborted) setError(err instanceof Error ? err.message : String(err));
      }
    }, () => {
      if (requestAbortRef.current === controller) {
        requestAbortRef.current = null;
      }
      if (!signal.aborted) {
        setLoading(false);
        setRefreshing(false);
      }
    });
  };

  useEffect(() => {
    setData(null);
    setSelectedName(null);
    void load();
    return () => {
      requestAbortRef.current?.abort();
      requestAbortRef.current = null;
    };
  }, [load]);

  return {
    data,
    selectedName,
    setSelectedName,
    loading,
    refreshing,
    error,
    load,
  };
}
