import { useEffect, useRef, useState } from "react";
import type { InboxWatchResponse } from "@flamingo/protocol";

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
  useEffect(() => {
    const controller = new AbortController();
    const waitRetry = () =>
      new Promise<void>((resolve) => {
        if (controller.signal.aborted) {
          resolve();
          return;
        }
        const timer = setTimeout(resolve, 5_000);
        controller.signal.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });

    setInboxLiveConnected(false);
    void (async () => {
      let afterSeq = initialLastSeq;
      let connected = false;
      while (!controller.signal.aborted) {
        try {
          const timeoutMs = connected ? 25000 : 0;
          const res = await fetch(
            `/api/console/inbox/watch?afterSeq=${afterSeq}&timeoutMs=${timeoutMs}`,
            { signal: controller.signal, headers: { Accept: "application/json" } },
          );
          if (!res.ok) {
            connected = false;
            setInboxLiveConnected(false);
            await waitRetry();
            continue;
          }
          const data = (await res.json()) as InboxWatchResponse;
          if (controller.signal.aborted) return;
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
        } catch {
          if (controller.signal.aborted) return;
          connected = false;
          setInboxLiveConnected(false);
          await waitRetry();
        }
      }
    })();
    return () => controller.abort();
  }, [initialLastSeq]);

  return {
    unreadInboxCount,
    setUnreadInboxCount,
    inboxLiveConnected,
    inboxLiveVersion,
  };
}
