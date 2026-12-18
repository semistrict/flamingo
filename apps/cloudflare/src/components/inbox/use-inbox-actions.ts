import { useState, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import type { InboxEvent, InboxFilter } from "@flamingo/protocol";
import type { ConsoleDatabaseItem } from "@/server/console-fns.ts";
import {
  reconcileInboxEventRollback,
  type InboxListState,
} from "@/components/console-ux-helpers.ts";
import { toastManager } from "@/components/ui/toast";

interface UseInboxActionsOptions {
  filter: InboxFilter;
  databaseFilter: string;
  selectedDatabase: ConsoleDatabaseItem | null;
  unreadCount: number;
  filterRef: MutableRefObject<InboxFilter>;
  databaseFilterRef: MutableRefObject<string>;
  onUnreadCountChangeRef: MutableRefObject<(count: number) => void>;
  setListState: Dispatch<SetStateAction<InboxListState>>;
  setError: Dispatch<SetStateAction<string | null>>;
}

export function useInboxActions({
  filter,
  databaseFilter,
  selectedDatabase,
  unreadCount,
  filterRef,
  databaseFilterRef,
  onUnreadCountChangeRef,
  setListState,
  setError,
}: UseInboxActionsOptions) {
  const [busyAction, setBusyAction] = useState(false);

  async function handleMarkRead(event: InboxEvent, unread = false) {
    const activeFilter = filter;
    const activeDbFilter = databaseFilter;
    const prevReadAt = event.readAt;
    const nowIso = new Date().toISOString();
    setError(null);
    setListState((prev) => {
      const updated = prev.events.map((item) =>
        item.id === event.id ? { ...item, readAt: unread ? null : nowIso } : item,
      );
      return {
        ...prev,
        events:
          activeFilter === "unread" && !unread
            ? updated.filter((item) => item.id !== event.id)
            : updated,
      };
    });
    const rollback = (message: string) => {
      setError(message);
      setListState((prev) => {
        const stillMatchesView =
          filterRef.current === activeFilter && databaseFilterRef.current === activeDbFilter;
        return {
          ...prev,
          events: reconcileInboxEventRollback(prev.events, event, {
            restoredReadAt: prevReadAt,
            shouldBeVisible: stillMatchesView,
          }),
        };
      });
    };
    try {
      const res = await fetch("/api/console/inbox/read", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ eventId: event.id, unread }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        unreadCount?: number;
        error?: { message?: string };
      };
      if (!res.ok) {
        rollback(
          data.error?.message ??
            `Could not mark item as ${unread ? "unread" : "read"} (HTTP ${res.status})`,
        );
        return;
      }
      if (typeof data.unreadCount === "number") {
        onUnreadCountChangeRef.current(data.unreadCount);
      }
    } catch (err) {
      rollback(err instanceof Error ? err.message : "Network error while updating inbox item");
    }
  }

  async function handleMarkAllRead() {
    if (busyAction) return;
    const activeFilter = filter;
    const activeDbFilter = databaseFilter;
    const dbLabel = selectedDatabase?.name ?? activeDbFilter;
    if (!activeDbFilter && unreadCount === 0) return;
    setBusyAction(true);
    setError(null);
    try {
      const res = await fetch("/api/console/inbox/read", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          all: true,
          ...(activeDbFilter ? { databaseId: activeDbFilter } : {}),
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        unreadCount?: number;
        updated?: number;
        error?: { message?: string };
      };
      if (!res.ok) {
        const msg = data.error?.message ?? `Could not mark items as read (HTTP ${res.status})`;
        setError(msg);
        toastManager.add({ title: "Could not mark items as read", description: msg, type: "error" });
        return;
      }
      const nowIso = new Date().toISOString();
      if (typeof data.unreadCount === "number") {
        onUnreadCountChangeRef.current(data.unreadCount);
      } else if (!activeDbFilter) {
        onUnreadCountChangeRef.current(0);
      }
      if (filterRef.current === activeFilter && databaseFilterRef.current === activeDbFilter) {
        setListState((prev) => ({
          ...prev,
          events:
            activeFilter === "unread"
              ? activeDbFilter
                ? prev.events.filter((item) => item.databaseId !== activeDbFilter)
                : []
              : prev.events.map((item) =>
                  item.readAt || (activeDbFilter && item.databaseId !== activeDbFilter)
                    ? item
                    : { ...item, readAt: nowIso },
                ),
          ...(activeFilter === "unread" ? { nextBeforeSeq: null, hasLoadedMore: false } : {}),
        }));
      }
      toastManager.add({
        title: activeDbFilter
          ? data.updated && data.updated > 0
            ? `Marked items in "${dbLabel}" as read`
            : `No unread items in "${dbLabel}"`
          : "Marked all inbox items as read",
        type: "success",
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Network error while marking items read";
      setError(msg);
      toastManager.add({ title: "Could not mark items as read", description: msg, type: "error" });
    } finally {
      setBusyAction(false);
    }
  }

  async function handleArchive(event: InboxEvent, archived = true) {
    const activeFilter = filter;
    const activeDbFilter = databaseFilter;
    setError(null);
    setListState((prev) => ({
      ...prev,
      events: prev.events.filter((item) => item.id !== event.id),
    }));
    const rollback = (message: string) => {
      setError(message);
      setListState((prev) => {
        const stillMatchesView =
          filterRef.current === activeFilter && databaseFilterRef.current === activeDbFilter;
        return {
          ...prev,
          events: reconcileInboxEventRollback(prev.events, event, {
            shouldBeVisible: stillMatchesView,
          }),
        };
      });
    };
    try {
      const res = await fetch("/api/console/inbox/archive", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ eventId: event.id, archived }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        unreadCount?: number;
        error?: { message?: string };
      };
      if (!res.ok) {
        rollback(
          data.error?.message ??
            `Could not ${archived ? "archive" : "restore"} item (HTTP ${res.status})`,
        );
        return;
      }
      if (typeof data.unreadCount === "number") {
        onUnreadCountChangeRef.current(data.unreadCount);
      }
    } catch (err) {
      rollback(
        err instanceof Error
          ? err.message
          : `Network error while ${archived ? "archiving" : "restoring"} inbox item`,
      );
    }
  }

  async function handleArchiveRead() {
    if (busyAction) return;
    const activeFilter = filter;
    const activeDbFilter = databaseFilter;
    const dbLabel = selectedDatabase?.name ?? activeDbFilter;
    setBusyAction(true);
    setError(null);
    try {
      const res = await fetch("/api/console/inbox/archive", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          allRead: true,
          ...(activeDbFilter ? { databaseId: activeDbFilter } : {}),
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        updated?: number;
        unreadCount?: number;
        error?: { message?: string };
      };
      if (!res.ok) {
        const msg = data.error?.message ?? `Could not archive read events (HTTP ${res.status})`;
        setError(msg);
        toastManager.add({
          title: "Could not archive read events",
          description: msg,
          type: "error",
        });
        return;
      }
      if (typeof data.unreadCount === "number") {
        onUnreadCountChangeRef.current(data.unreadCount);
      }
      if (
        activeFilter === "all" &&
        filterRef.current === activeFilter &&
        databaseFilterRef.current === activeDbFilter
      ) {
        setListState((prev) => ({
          ...prev,
          events: prev.events.filter(
            (item) =>
              item.readAt === null || (activeDbFilter !== "" && item.databaseId !== activeDbFilter),
          ),
        }));
      }
      toastManager.add({
        title:
          data.updated && data.updated > 0
            ? activeDbFilter
              ? `Archived ${data.updated} read ${data.updated === 1 ? "event" : "events"} in "${dbLabel}"`
              : `Archived ${data.updated} read ${data.updated === 1 ? "event" : "events"}`
            : activeDbFilter
              ? `No read events to archive in "${dbLabel}"`
              : "No read events to archive",
        type: "success",
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Network error while archiving read events";
      setError(msg);
      toastManager.add({ title: "Could not archive read events", description: msg, type: "error" });
    } finally {
      setBusyAction(false);
    }
  }

  return {
    busyAction,
    handleMarkRead,
    handleMarkAllRead,
    handleArchive,
    handleArchiveRead,
  };
}
