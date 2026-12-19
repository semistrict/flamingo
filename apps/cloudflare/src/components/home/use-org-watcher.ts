import { useEffect, useRef, useState } from "react";
import type { OrgChangeArea, OrgWatchResult } from "@/dos/org-events.ts";

export type { OrgChangeArea, OrgWatchResult };

export const ORG_CHANGED_EVENT = "flamingo:org-changed";

export interface OrgChangedEventDetail {
  seq: number;
  areas: OrgChangeArea[];
}

const LONG_POLL_TIMEOUT_MS = 25_000;
const BACKOFF_MS = [1_000, 2_000, 4_000, 10_000] as const;
const ALL_AREAS: OrgChangeArea[] = [
  "databases",
  "folders",
  "teams",
  "theme",
  "connections",
  "access",
  "audit",
];

export function useOrgWatcher(params?: {
  enabled?: boolean;
  onChange?: (areas: OrgChangeArea[], seq: number) => void;
}) {
  const enabled = params?.enabled ?? true;
  const onChange = params?.onChange;
  const [orgLiveConnected, setOrgLiveConnected] = useState(false);
  const [orgLiveVersion, setOrgLiveVersion] = useState(0);

  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const epochRef = useRef<string | null>(null);

  useEffect(() => {
    if (!enabled) {
      epochRef.current = null;
      setOrgLiveConnected(false);
      return;
    }

    let disposed = false;
    epochRef.current = null;
    let activeFetch: AbortController | null = null;
    let wakeWaiter: (() => void) | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let wasHidden = false;

    const cancelSleep = () => {
      if (retryTimer !== null) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      if (wakeWaiter) {
        const wake = wakeWaiter;
        wakeWaiter = null;
        wake();
      }
    };

    const waitUntilWoken = () =>
      new Promise<void>((resolve) => {
        if (disposed) {
          resolve();
          return;
        }
        wakeWaiter = resolve;
      });

    const waitDelay = (ms: number) =>
      new Promise<void>((resolve) => {
        if (disposed) {
          resolve();
          return;
        }
        wakeWaiter = resolve;
        retryTimer = setTimeout(() => {
          retryTimer = null;
          if (wakeWaiter === resolve) wakeWaiter = null;
          resolve();
        }, ms);
      });

    const emitOrgChange = (seq: number, areas: OrgChangeArea[]) => {
      setOrgLiveVersion((v) => v + 1);
      onChangeRef.current?.(areas, seq);
      if (typeof window !== "undefined") {
        window.dispatchEvent(
          new CustomEvent<OrgChangedEventDetail>(ORG_CHANGED_EVENT, {
            detail: { seq, areas },
          }),
        );
      }
    };

    const handleVisibilityChange = () => {
      if (disposed) return;
      if (document.hidden) {
        wasHidden = true;
        setOrgLiveConnected(false);
        activeFetch?.abort();
        activeFetch = null;
        cancelSleep();
      } else {
        cancelSleep();
      }
    };

    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", handleVisibilityChange);
    }

    void (async () => {
      let lastSeq: number | null = null;
      let backoffIndex = 0;

      while (!disposed) {
        if (typeof document !== "undefined" && document.hidden) {
          wasHidden = true;
          setOrgLiveConnected(false);
          await waitUntilWoken();
          continue;
        }

        if (wasHidden) {
          wasHidden = false;
          backoffIndex = 0;
          if (lastSeq === null) {
            emitOrgChange(0, [...ALL_AREAS]);
          }
        }

        const controller = new AbortController();
        activeFetch = controller;

        try {
          const search = new URLSearchParams({ timeoutMs: String(LONG_POLL_TIMEOUT_MS) });
          if (lastSeq !== null) search.set("afterSeq", String(lastSeq));
          if (epochRef.current !== null) search.set("epoch", epochRef.current);
          setOrgLiveConnected(true);
          const res = await fetch(`/api/console/org/watch?${search.toString()}`, {
            signal: controller.signal,
            headers: { Accept: "application/json" },
          });
          if (disposed) return;
          if (!res.ok) {
            setOrgLiveConnected(false);
            const delay = BACKOFF_MS[Math.min(backoffIndex, BACKOFF_MS.length - 1)]!;
            backoffIndex = Math.min(backoffIndex + 1, BACKOFF_MS.length - 1);
            await waitDelay(delay);
            continue;
          }
          const data = (await res.json()) as OrgWatchResult;
          if (disposed) return;
          backoffIndex = 0;
          setOrgLiveConnected(true);
          const epochChanged =
            epochRef.current !== null && Boolean(data.epoch) && data.epoch !== epochRef.current;
          if (data.epoch) epochRef.current = data.epoch;
          const isNewer = lastSeq === null ? true : data.seq !== lastSeq || epochChanged;
          lastSeq = data.seq;
          if (!data.timedOut && isNewer) {
            emitOrgChange(data.seq, data.areas);
          }
          if (data.evicted) {
            await waitDelay(3_000 + Math.random() * 5_000);
          }
        } catch {
          if (disposed) return;
          if (typeof document !== "undefined" && document.hidden) {
            setOrgLiveConnected(false);
            continue;
          }
          setOrgLiveConnected(false);
          const delay = BACKOFF_MS[Math.min(backoffIndex, BACKOFF_MS.length - 1)]!;
          backoffIndex = Math.min(backoffIndex + 1, BACKOFF_MS.length - 1);
          await waitDelay(delay);
        } finally {
          if (activeFetch === controller) {
            activeFetch = null;
          }
        }
      }
    })();

    return () => {
      disposed = true;
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleVisibilityChange);
      }
      activeFetch?.abort();
      activeFetch = null;
      cancelSleep();
    };
  }, [enabled]);

  return {
    orgLiveConnected,
    orgLiveVersion,
  };
}
