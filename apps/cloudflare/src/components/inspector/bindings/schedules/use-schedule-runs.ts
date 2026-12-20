import { useCallback, useRef, useState, type MutableRefObject } from "react";
import type { BindingScheduleRun } from "@flamingo/protocol";
import { fetchScheduleRuns } from "./helpers";

export function useScheduleRuns({
  databaseId,
  sessionId,
  activeDbRef,
}: {
  databaseId: string;
  sessionId?: string | null;
  activeDbRef: MutableRefObject<string>;
}) {
  const [expandedHistoryId, setExpandedHistoryId] = useState<string | null>(null);
  const [runsBySchedule, setRunsBySchedule] = useState<Record<string, BindingScheduleRun[]>>({});
  const [runsLoadingId, setRunsLoadingId] = useState<string | null>(null);
  const [runsErrorBySchedule, setRunsErrorBySchedule] = useState<Record<string, string>>({});

  const expandedHistoryIdRef = useRef<string | null>(expandedHistoryId);
  expandedHistoryIdRef.current = expandedHistoryId;

  const loadRunsForSchedule = useCallback(
    async (scheduleId: string, opts?: { silent?: boolean }) => {
      const targetDb = databaseId;
      if (!opts?.silent) setRunsLoadingId(scheduleId);
      setRunsErrorBySchedule((prev) => {
        const next = { ...prev };
        delete next[scheduleId];
        return next;
      });
      try {
        const runs = await fetchScheduleRuns(targetDb, scheduleId, sessionId);
        if (activeDbRef.current !== targetDb) return;
        setRunsBySchedule((prev) => ({ ...prev, [scheduleId]: runs }));
      } catch (err) {
        if (activeDbRef.current !== targetDb) return;
        setRunsErrorBySchedule((prev) => ({
          ...prev,
          [scheduleId]: err instanceof Error ? err.message : String(err),
        }));
      } finally {
        if (activeDbRef.current === targetDb && !opts?.silent) {
          setRunsLoadingId((cur) => (cur === scheduleId ? null : cur));
        }
      }
    },
    [activeDbRef, databaseId, sessionId],
  );

  const handleToggleHistory = useCallback(
    (scheduleId: string) => {
      if (expandedHistoryId === scheduleId) {
        setExpandedHistoryId(null);
        return;
      }
      setExpandedHistoryId(scheduleId);
      void loadRunsForSchedule(scheduleId);
    },
    [expandedHistoryId, loadRunsForSchedule],
  );

  const prependRun = useCallback((scheduleId: string, run: BindingScheduleRun) => {
    setRunsBySchedule((prev) => ({
      ...prev,
      [scheduleId]: [run, ...(prev[scheduleId] ?? []).filter((r) => r.id !== run.id)].slice(0, 20),
    }));
  }, []);

  const resetRuns = useCallback(() => {
    setExpandedHistoryId(null);
    setRunsBySchedule({});
    setRunsErrorBySchedule({});
  }, []);

  const collapseHistoryIfMatches = useCallback((scheduleId: string) => {
    setExpandedHistoryId((cur) => (cur === scheduleId ? null : cur));
  }, []);

  return {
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
  };
}
