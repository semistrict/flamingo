import { useEffect, useRef, useState } from "react";
import { useLatest } from "@flamingo/react/use-latest";
import type { BindingSchedule } from "@flamingo/protocol";
import { toastManager } from "@/components/ui/toast";
import {
  buildRunToast,
  deleteDatabaseSchedule,
  fetchDatabaseSchedules,
  formatUtcShort,
  patchScheduleEnabled,
  triggerScheduleRunNow,
} from "./helpers";
import { useScheduleRuns } from "./use-schedule-runs";
import { whilePending, withCleanup } from "@/lib/pending.ts";

function withoutKey(record: Record<string, boolean>, key: string): Record<string, boolean> {
  const next = { ...record };
  delete next[key];
  return next;
}

export function useSchedules({
  databaseId,
  sessionId,
  liveVersion,
}: {
  databaseId: string;
  sessionId?: string | null;
  liveVersion?: number;
}) {
  const [schedules, setSchedules] = useState<BindingSchedule[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [dialogOpen, setDialogOpen] = useState(false);
  const [editingSchedule, setEditingSchedule] = useState<BindingSchedule | null>(null);

  const [deleteTarget, setDeleteTarget] = useState<BindingSchedule | null>(null);
  const [deleting, setDeleting] = useState(false);

  const [togglingIds, setTogglingIds] = useState<Record<string, boolean>>({});
  const [runningIds, setRunningIds] = useState<Record<string, boolean>>({});

  const requestAbortRef = useRef<AbortController | null>(null);
  const activeDbRef = useLatest(databaseId);
  const lastLiveVersionRef = useRef(liveVersion ?? 0);

  const {
    expandedHistoryId,
    expandedHistoryIdRef,
    runsBySchedule,
    runsLoadingId,
    runsErrorBySchedule,
    loadRunsForSchedule,
    handleToggleHistory,
    prependRun,
    resetRuns,
    collapseHistoryIfMatches,
  } = useScheduleRuns({ databaseId, sessionId, activeDbRef });

  const loadSchedules = async (opts?: { isRefresh?: boolean }) => {
    requestAbortRef.current?.abort();
    const controller = new AbortController();
    requestAbortRef.current = controller;
    const { signal } = controller;

    if (!opts?.isRefresh) setLoading(true);
    setError(null);
    await withCleanup(async () => {
      try {
        const nextSchedules = await fetchDatabaseSchedules(databaseId, sessionId, signal);
        if (signal.aborted) return;
        setSchedules(nextSchedules);
      } catch (err) {
        if (!signal.aborted) {
          setError(err instanceof Error ? err.message : String(err));
        }
      }
    }, () => {
      if (requestAbortRef.current === controller) {
        requestAbortRef.current = null;
      }
      if (!signal.aborted) {
        setLoading(false);
      }
    });
  };

  useEffect(() => {
    setSchedules([]);
    setDialogOpen(false);
    setEditingSchedule(null);
    setDeleteTarget(null);
    resetRuns();
    void loadSchedules();
    return () => {
      requestAbortRef.current?.abort();
      requestAbortRef.current = null;
    };
  }, [loadSchedules, resetRuns]);

  useEffect(() => {
    const version = liveVersion ?? 0;
    if (version === 0) {
      lastLiveVersionRef.current = 0;
      return;
    }
    if (version === lastLiveVersionRef.current) return;
    lastLiveVersionRef.current = version;
    const timer = setTimeout(() => {
      void loadSchedules({ isRefresh: true });
      if (expandedHistoryIdRef.current) {
        void loadRunsForSchedule(expandedHistoryIdRef.current, { silent: true });
      }
    }, 150);
    return () => clearTimeout(timer);
  }, [expandedHistoryIdRef, liveVersion, loadSchedules, loadRunsForSchedule]);

  const handleToggleEnabled = async (schedule: BindingSchedule, nextEnabled: boolean) => {
    const targetDb = databaseId;
    setTogglingIds((prev) => ({ ...prev, [schedule.id]: true }));
    await withCleanup(async () => {
      try {
        const result = await patchScheduleEnabled(targetDb, schedule.id, nextEnabled, sessionId);
        if (activeDbRef.current !== targetDb) return;
        if (!result.ok) {
          toastManager.add({
            title: `Could not ${nextEnabled ? "resume" : "pause"} "${schedule.name}"`,
            description: result.message,
            type: "error",
          });
          return;
        }
        const updated = result.schedule;
        if (updated) {
          setSchedules((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
        }
        toastManager.add({
          title: nextEnabled ? `Resumed "${schedule.name}"` : `Paused "${schedule.name}"`,
          description:
            nextEnabled && updated?.nextRunAt
              ? `Next run: ${formatUtcShort(updated.nextRunAt)}`
              : "Automatic runs are paused until re-enabled.",
          type: "success",
        });
      } catch (err) {
        if (activeDbRef.current !== targetDb) return;
        toastManager.add({
          title: `Could not update "${schedule.name}"`,
          description: err instanceof Error ? err.message : "Network error.",
          type: "error",
        });
      }
    }, () => {
      setTogglingIds((prev) => withoutKey(prev, schedule.id));
    });
  };

  const handleRunNow = async (schedule: BindingSchedule) => {
    const targetDb = databaseId;
    setRunningIds((prev) => ({ ...prev, [schedule.id]: true }));
    await withCleanup(async () => {
      try {
        const result = await triggerScheduleRunNow(targetDb, schedule.id, sessionId);
        if (activeDbRef.current !== targetDb) return;
        if (!result.ok) {
          toastManager.add({
            title: `Could not run "${schedule.name}"`,
            description: result.message,
            type: "error",
          });
          return;
        }
        const { payload } = result;
        if (payload.schedule) {
          const updated = payload.schedule;
          setSchedules((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
        }
        if (payload.run) {
          prependRun(schedule.id, payload.run);
          toastManager.add(buildRunToast(schedule, payload.run));
        }
      } catch (err) {
        if (activeDbRef.current !== targetDb) return;
        toastManager.add({
          title: `Could not run "${schedule.name}"`,
          description: err instanceof Error ? err.message : "Network error.",
          type: "error",
        });
      }
    }, () => {
      setRunningIds((prev) => withoutKey(prev, schedule.id));
    });
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget || deleting) return;
    const target = deleteTarget;
    const targetDb = databaseId;
    await whilePending(setDeleting, async () => {
      try {
        const result = await deleteDatabaseSchedule(targetDb, target.id, sessionId);
        if (activeDbRef.current !== targetDb) return;
        if (!result.ok) {
          toastManager.add({
            title: `Could not delete "${target.name}"`,
            description: result.message,
            type: "error",
          });
          return;
        }
        setSchedules((prev) => prev.filter((s) => s.id !== target.id));
        collapseHistoryIfMatches(target.id);
        setDeleteTarget(null);
        toastManager.add({
          title: `Deleted "${target.name}"`,
          description: "Removed schedule and its run history.",
          type: "success",
        });
      } catch (err) {
        if (activeDbRef.current !== targetDb) return;
        toastManager.add({
          title: `Could not delete "${target.name}"`,
          description: err instanceof Error ? err.message : "Network error.",
          type: "error",
        });
      }
    });
  };

  const handleScheduleSaved = (saved: BindingSchedule, created: boolean) => {
    setSchedules((prev) =>
      created ? [saved, ...prev] : prev.map((s) => (s.id === saved.id ? saved : s)),
    );
  };

  const openCreateDialog = () => {
    setEditingSchedule(null);
    setDialogOpen(true);
  };

  const openEditDialog = (schedule: BindingSchedule) => {
    setEditingSchedule(schedule);
    setDialogOpen(true);
  };

  return {
    schedules,
    loading,
    error,
    dialogOpen,
    setDialogOpen,
    editingSchedule,
    deleteTarget,
    setDeleteTarget,
    deleting,
    togglingIds,
    runningIds,
    expandedHistoryId,
    runsBySchedule,
    runsLoadingId,
    runsErrorBySchedule,
    loadSchedules,
    handleToggleHistory,
    handleToggleEnabled,
    handleRunNow,
    handleConfirmDelete,
    handleScheduleSaved,
    openCreateDialog,
    openEditDialog,
  };
}
