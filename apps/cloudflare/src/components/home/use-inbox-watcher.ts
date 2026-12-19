import { useEffect, useRef, useState } from "react";
import type { InboxWatchResponse } from "@flamingo/protocol";

type InboxWatchPayload = InboxWatchResponse & { evicted?: boolean };

const LONG_POLL_TIMEOUT_MS = 25_000;
const RETRY_DELAY_MS = 5_000;

export function useInboxWatcher(params: {
  initialUnreadCount: number;
  initialLastSeq: number;
  onEventsReceived: () => void;
}) {
  const { initialUnreadCount, initialLastSeq, onEventsReceived } = params;
  const [unreadInboxCount, setUnreadInboxCount] = useState(initialUnreadCount);
  const [inboxLiveConnected, setInboxLiveConnected] = useState(false);
  const [inboxLiveVersion, setInboxLiveVersion] = useState(0);

  const onEventsRef = useRef(onEventsReceived);
  onEventsRef.current = onEventsReceived;

  // Background live watcher for the current user's inbox stream.
  // Pauses long-polling while the tab is hidden and resumes immediately on visibilitychange.
  useEffect(() => {
    let disposed = false;
    let activeFetch: AbortController | null = null;
    let wakeWaiter: (() => void) | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let connected = false;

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

    const handleVisibilityChange = () => {
      if (disposed) return;
      if (document.hidden) {
        connected = false;
        setInboxLiveConnected(false);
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

    setInboxLiveConnected(false);
    void (async () => {
      let afterSeq = initialLastSeq;
      while (!disposed) {
        if (typeof document !== "undefined" && document.hidden) {
          connected = false;
          setInboxLiveConnected(false);
          await waitUntilWoken();
          continue;
        }

        const controller = new AbortController();
        activeFetch = controller;

        try {
          const timeoutMs = connected ? LONG_POLL_TIMEOUT_MS : 0;
          const res = await fetch(
            `/api/console/inbox/watch?afterSeq=${afterSeq}&timeoutMs=${timeoutMs}`,
            { signal: controller.signal, headers: { Accept: "application/json" } },
          );
          if (disposed) return;
          if (!res.ok) {
            connected = false;
            setInboxLiveConnected(false);
            await waitDelay(RETRY_DELAY_MS);
            continue;
          }
          const data = (await res.json()) as InboxWatchPayload;
          if (disposed) return;
          if (!connected) {
            connected = true;
            setInboxLiveConnected(true);
          }
          afterSeq = data.lastSeq;
          setUnreadInboxCount(data.unreadCount);
          if (data.events.length > 0) {
            onEventsRef.current();
          }
          if (data.events.length > 0 || !data.timedOut) {
            setInboxLiveVersion((v) => v + 1);
          }
          if (data.evicted) {
            await waitDelay(3_000 + Math.random() * 5_000);
          }
        } catch {
          if (disposed) return;
          if (typeof document !== "undefined" && document.hidden) {
            connected = false;
            setInboxLiveConnected(false);
            continue;
          }
          connected = false;
          setInboxLiveConnected(false);
          await waitDelay(RETRY_DELAY_MS);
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
  }, [initialLastSeq]);

  return {
    unreadInboxCount,
    setUnreadInboxCount,
    inboxLiveConnected,
    inboxLiveVersion,
  };
}
