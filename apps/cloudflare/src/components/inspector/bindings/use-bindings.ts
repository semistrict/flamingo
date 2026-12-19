import { useCallback, useEffect, useRef, useState } from "react";
import type {
  ConsoleBindingInfo,
  ConsoleDatabaseBindingsResponse,
} from "@/api/console-databases-api.ts";
import { toastManager } from "@/components/ui/toast";
import { consoleApiError } from "@/lib/api-error.ts";
import { buildSessionHeaders } from "@/lib/session-headers.ts";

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
  const [deleteTarget, setDeleteTarget] = useState<ConsoleBindingInfo | null>(null);
  const [deleting, setDeleting] = useState(false);
  const deletingRef = useRef(false);
  const activeDatabaseIdRef = useRef(databaseId);
  activeDatabaseIdRef.current = databaseId;
  const requestAbortRef = useRef<AbortController | null>(null);

  const load = useCallback(
    async (opts?: { isRefresh?: boolean }) => {
      requestAbortRef.current?.abort();
      const controller = new AbortController();
      requestAbortRef.current = controller;
      const { signal } = controller;

      if (opts?.isRefresh) setRefreshing(true);
      else setLoading(true);
      setError(null);
      try {
        const res = await fetch(
          `/api/console/databases/${encodeURIComponent(databaseId)}/bindings`,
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
          throw new Error(body.error?.message ?? `Failed to load bindings (${res.status})`);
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
      } finally {
        if (requestAbortRef.current === controller) {
          requestAbortRef.current = null;
        }
        if (!signal.aborted) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [databaseId, sessionId],
  );

  useEffect(() => {
    setData(null);
    setSelectedName(null);
    setDeleteTarget(null);
    void load();
    return () => {
      requestAbortRef.current?.abort();
      requestAbortRef.current = null;
    };
  }, [load]);

  const handleBindingSaved = useCallback(
    (saved: ConsoleBindingInfo) => {
      const targetDatabaseId = databaseId;
      if (activeDatabaseIdRef.current !== targetDatabaseId) return;
      setData((prev) => {
        const list = prev?.bindings ?? [];
        const nextBindings = [
          ...list.filter((b) => b.name !== saved.name),
          saved,
        ].sort((a, b) => a.name.localeCompare(b.name));
        return { bindings: nextBindings };
      });
      setSelectedName(saved.name);
      void load({ isRefresh: true });
    },
    [databaseId, load],
  );

  const handleConfirmDelete = useCallback(async () => {
    if (!deleteTarget || deletingRef.current) return;
    const target = deleteTarget;
    const targetDatabaseId = databaseId;
    deletingRef.current = true;
    setDeleting(true);
    try {
      const res = await fetch(
        `/api/console/databases/${encodeURIComponent(targetDatabaseId)}/bindings/${encodeURIComponent(target.name)}`,
        {
          method: "DELETE",
          headers: buildSessionHeaders(sessionId, { Accept: "application/json" }),
        },
      );
      const body = await res.json().catch(() => ({}));
      if (activeDatabaseIdRef.current !== targetDatabaseId) return;
      if (!res.ok) {
        const apiErr = consoleApiError(body, res.status);
        toastManager.add({
          title: `Could not delete env.${target.name}`,
          description: apiErr.hint ? `${apiErr.message} ${apiErr.hint}` : apiErr.message,
          type: "error",
        });
        return;
      }
      const remaining = (data?.bindings ?? []).filter((b) => b.name !== target.name);
      setDeleteTarget(null);
      setData((prev) =>
        prev ? { bindings: prev.bindings.filter((b) => b.name !== target.name) } : prev,
      );
      setSelectedName((cur) => (cur === target.name ? (remaining[0]?.name ?? null) : cur));
      toastManager.add({
        title: `Deleted env.${target.name}`,
        description: `Removed flamingo:bindings/${target.name} from this database.`,
        type: "success",
      });
      void load({ isRefresh: true });
    } catch (err) {
      if (activeDatabaseIdRef.current !== targetDatabaseId) return;
      toastManager.add({
        title: `Could not delete env.${target.name}`,
        description: err instanceof Error ? err.message : "Network error while deleting binding.",
        type: "error",
      });
    } finally {
      deletingRef.current = false;
      setDeleting(false);
    }
  }, [data, databaseId, deleteTarget, load, sessionId]);

  const handleDeleteDialogOpenChange = useCallback(
    (open: boolean) => {
      if (!open && !deleting && !deletingRef.current) setDeleteTarget(null);
    },
    [deleting],
  );

  return {
    data,
    selectedName,
    setSelectedName,
    loading,
    refreshing,
    error,
    deleteTarget,
    setDeleteTarget,
    deleting,
    load,
    handleBindingSaved,
    handleConfirmDelete,
    handleDeleteDialogOpenChange,
  };
}
