import { useState, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import type { InboxEvent, InboxEventKind, InboxFilter } from "@flamingo/protocol";
import { kindsForInboxCategory, type InboxCategory } from "@/lib/inbox-categories.ts";
import type { ConsoleDatabaseItem } from "@/server/console-fns.ts";
import {
  reconcileInboxEventRollback,
  type InboxListState,
} from "@/components/console-ux-helpers.ts";
import { toastManager } from "@/components/ui/toast";
import { whilePending } from "@/lib/pending.ts";

interface UseInboxActionsOptions {
  filter: InboxFilter;
  databaseFilter: string;
  categoryFilter: InboxCategory;
  selectedDatabase: ConsoleDatabaseItem | null;
  unreadCount: number;
  filterRef: MutableRefObject<InboxFilter>;
  databaseFilterRef: MutableRefObject<string>;
  onUnreadCountChangeRef: MutableRefObject<(count: number) => void>;
  setUnreadByKind: Dispatch<SetStateAction<Partial<Record<InboxEventKind, number>> | null>>;
  setListState: Dispatch<SetStateAction<InboxListState>>;
  setError: Dispatch<SetStateAction<string | null>>;
}

export function useInboxActions({
  filter,
  databaseFilter,
  categoryFilter,
  selectedDatabase,
  unreadCount,
  filterRef,
  databaseFilterRef,
  onUnreadCountChangeRef,
  setUnreadByKind,
  setListState,
  setError,
}: UseInboxActionsOptions) {
  const [busyAction, setBusyAction] = useState(false);

  function applyAuthoritativeUnreadByKind(
    activeDbFilter: string,
    unreadByKind: Partial<Record<InboxEventKind, number>> | undefined,
  ) {
    if (
      unreadByKind &&
      typeof unreadByKind === "object" &&
      !Array.isArray(unreadByKind) &&
      activeDbFilter === databaseFilterRef.current
    ) {
      setUnreadByKind(unreadByKind);
    }
  }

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
        body: JSON.stringify({
          eventId: event.id,
          unread,
          ...(activeDbFilter ? { siteId: activeDbFilter } : {}),
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        unreadCount?: number;
        unreadByKind?: Partial<Record<InboxEventKind, number>>;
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
      applyAuthoritativeUnreadByKind(activeDbFilter, data.unreadByKind);
    } catch (err) {
      rollback(err instanceof Error ? err.message : "Network error while updating inbox item");
    }
  }

  async function handleMarkAllRead() {
    if (busyAction) return;
    const activeFilter = filter;
    const activeDbFilter = databaseFilter;
    const activeCategory = categoryFilter;
    const activeKinds = kindsForInboxCategory(activeCategory);
    const activeKindSet = activeKinds ? new Set<InboxEventKind>(activeKinds) : null;
    const dbLabel = selectedDatabase?.name ?? activeDbFilter;
    if (!activeDbFilter && !activeKinds && unreadCount === 0) return;
    setError(null);
    await whilePending(setBusyAction, async () => {
      try {
        const res = await fetch("/api/console/inbox/read", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            all: true,
            ...(activeDbFilter ? { siteId: activeDbFilter } : {}),
            ...(activeKinds ? { kinds: activeKinds } : {}),
          }),
        });
        const data = (await res.json().catch(() => ({}))) as {
          unreadCount?: number;
          unreadByKind?: Partial<Record<InboxEventKind, number>>;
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
        } else if (!activeDbFilter && !activeKinds) {
          onUnreadCountChangeRef.current(0);
        }
        applyAuthoritativeUnreadByKind(activeDbFilter, data.unreadByKind);
        if (filterRef.current === activeFilter && databaseFilterRef.current === activeDbFilter) {
          const matchesScope = (item: InboxEvent) =>
            (!activeDbFilter || item.siteId === activeDbFilter) &&
            (!activeKindSet || activeKindSet.has(item.kind));
          setListState((prev) => ({
            ...prev,
            events:
              activeFilter === "unread"
                ? !activeDbFilter && !activeKindSet
                  ? []
                  : prev.events.filter((item) => !matchesScope(item))
                : prev.events.map((item) =>
                    item.readAt || !matchesScope(item) ? item : { ...item, readAt: nowIso },
                  ),
            ...(activeFilter === "unread" && !activeKindSet
              ? { nextBeforeSeq: null, hasLoadedMore: false }
              : {}),
          }));
        }
        const hasUpdated = Boolean(data.updated && data.updated > 0);
        const toastTitle =
          activeCategory !== "all"
            ? activeDbFilter
              ? hasUpdated
                ? `Marked ${activeCategory} in "${dbLabel}" as read`
                : `No unread ${activeCategory} in "${dbLabel}"`
              : hasUpdated
                ? `Marked ${activeCategory} as read`
                : `No unread ${activeCategory}`
            : activeDbFilter
              ? hasUpdated
                ? `Marked items in "${dbLabel}" as read`
                : `No unread items in "${dbLabel}"`
              : "Marked all inbox items as read";
        toastManager.add({
          title: toastTitle,
          type: "success",
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Network error while marking items read";
        setError(msg);
        toastManager.add({ title: "Could not mark items as read", description: msg, type: "error" });
      }
    });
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
        body: JSON.stringify({
          eventId: event.id,
          archived,
          ...(activeDbFilter ? { siteId: activeDbFilter } : {}),
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        unreadCount?: number;
        unreadByKind?: Partial<Record<InboxEventKind, number>>;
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
      applyAuthoritativeUnreadByKind(activeDbFilter, data.unreadByKind);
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
    const activeCategory = categoryFilter;
    const activeKinds = kindsForInboxCategory(activeCategory);
    const activeKindSet = activeKinds ? new Set<InboxEventKind>(activeKinds) : null;
    const dbLabel = selectedDatabase?.name ?? activeDbFilter;
    setError(null);
    await whilePending(setBusyAction, async () => {
      try {
        const res = await fetch("/api/console/inbox/archive", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            allRead: true,
            ...(activeDbFilter ? { siteId: activeDbFilter } : {}),
            ...(activeKinds ? { kinds: activeKinds } : {}),
          }),
        });
        const data = (await res.json().catch(() => ({}))) as {
          updated?: number;
          unreadCount?: number;
          unreadByKind?: Partial<Record<InboxEventKind, number>>;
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
        applyAuthoritativeUnreadByKind(activeDbFilter, data.unreadByKind);
        if (
          activeFilter === "all" &&
          filterRef.current === activeFilter &&
          databaseFilterRef.current === activeDbFilter
        ) {
          const matchesScope = (item: InboxEvent) =>
            (!activeDbFilter || item.siteId === activeDbFilter) &&
            (!activeKindSet || activeKindSet.has(item.kind));
          setListState((prev) => ({
            ...prev,
            events: prev.events.filter((item) => item.readAt === null || !matchesScope(item)),
          }));
        }
        const updatedCount = data.updated ?? 0;
        const eventNoun = updatedCount === 1 ? "event" : "events";
        const scopeNoun = activeCategory !== "all" ? `${activeCategory} ` : "";
        const toastTitle =
          updatedCount > 0
            ? activeDbFilter
              ? `Archived ${updatedCount} read ${scopeNoun}${eventNoun} in "${dbLabel}"`
              : `Archived ${updatedCount} read ${scopeNoun}${eventNoun}`
            : activeDbFilter
              ? `No read ${scopeNoun}events to archive in "${dbLabel}"`
              : `No read ${scopeNoun}events to archive`;
        toastManager.add({
          title: toastTitle,
          type: "success",
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Network error while archiving read events";
        setError(msg);
        toastManager.add({ title: "Could not archive read events", description: msg, type: "error" });
      }
    });
  }

  return {
    busyAction,
    handleMarkRead,
    handleMarkAllRead,
    handleArchive,
    handleArchiveRead,
  };
}
