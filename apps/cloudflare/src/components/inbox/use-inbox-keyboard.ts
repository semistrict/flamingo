import { useEffect, useRef, useState, type RefObject } from "react";
import type { InboxEvent, InboxFilter } from "@flamingo/protocol";

interface UseInboxKeyboardOptions {
  events: InboxEvent[];
  filter: InboxFilter;
  databaseFilter: string;
  listContainerRef: RefObject<HTMLDivElement | null>;
  onOpenEvent: (event: InboxEvent) => void;
  onMarkRead: (event: InboxEvent, unread?: boolean) => Promise<void>;
  onArchive: (event: InboxEvent, archived?: boolean) => Promise<void>;
}

function isInteractiveTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (target.closest('[role="dialog"], [role="alertdialog"], [role="listbox"], [role="menu"]')) {
    return true;
  }
  return false;
}

function hasOpenOverlay(): boolean {
  return Boolean(
    document.querySelector(
      '[data-slot="command-palette"], [data-slot="dialog-content"], [data-slot="alert-dialog-content"], [data-slot="select-content"], [data-slot="menu-content"]',
    ),
  );
}

/** Keyboard triage (`j`/`k`, `Enter`, `r`, `e`, `Escape`) driven by `focusedEventId`. */
export function useInboxKeyboard({
  events,
  filter,
  databaseFilter,
  listContainerRef,
  onOpenEvent,
  onMarkRead,
  onArchive,
}: UseInboxKeyboardOptions) {
  const [focusedEventId, setFocusedEventId] = useState<string | null>(null);

  // Clear keyboard triage focus when switching filters.
  useEffect(() => {
    setFocusedEventId(null);
  }, [filter, databaseFilter]);

  // Drop focus if the focused event is no longer in the visible list.
  useEffect(() => {
    setFocusedEventId((prev) => {
      if (prev === null) return null;
      return events.some((item) => item.id === prev) ? prev : null;
    });
  }, [events]);

  useEffect(() => {
    if (focusedEventId === null) return;
    const rows = listContainerRef.current?.querySelectorAll<HTMLElement>("[data-inbox-event-id]");
    if (!rows) return;
    for (const row of rows) {
      if (row.dataset.inboxEventId === focusedEventId) {
        row.scrollIntoView({ block: "nearest" });
        break;
      }
    }
  }, [focusedEventId, listContainerRef]);

  const triageStateRef = useRef({
    events,
    filter,
    focusedEventId,
    onOpenEvent,
    onMarkRead,
    onArchive,
  });
  triageStateRef.current = {
    events,
    filter,
    focusedEventId,
    onOpenEvent,
    onMarkRead,
    onArchive,
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (isInteractiveTarget(e.target) || hasOpenOverlay()) return;
      const {
        events: items,
        filter: activeFilter,
        focusedEventId: activeId,
      } = triageStateRef.current;
      if (items.length === 0) return;

      const currentIdx = activeId !== null ? items.findIndex((item) => item.id === activeId) : -1;
      const key = e.key;
      if (key === "j" || key === "ArrowDown") {
        e.preventDefault();
        const nextIdx = currentIdx < 0 ? 0 : Math.min(currentIdx + 1, items.length - 1);
        setFocusedEventId(items[nextIdx]?.id ?? null);
        return;
      }
      if (key === "k" || key === "ArrowUp") {
        e.preventDefault();
        const nextIdx = currentIdx < 0 ? items.length - 1 : Math.max(currentIdx - 1, 0);
        setFocusedEventId(items[nextIdx]?.id ?? null);
        return;
      }
      if (key === "Escape" && activeId !== null) {
        setFocusedEventId(null);
        return;
      }

      const activeEvent = currentIdx >= 0 ? items[currentIdx] : null;
      if (!activeEvent) return;

      const adjacentEventId = items[currentIdx + 1]?.id ?? items[currentIdx - 1]?.id ?? null;

      if (key === "Enter") {
        // Avoid double-triggering if focus is already on an inner button.
        if (e.target instanceof HTMLElement && e.target.tagName === "BUTTON") return;
        e.preventDefault();
        triageStateRef.current.onOpenEvent(activeEvent);
      } else if (key === "r") {
        if (activeEvent.archivedAt !== null) return;
        e.preventDefault();
        const markUnread = activeEvent.readAt !== null;
        if (activeFilter === "unread" && !markUnread) {
          setFocusedEventId(adjacentEventId);
        }
        void triageStateRef.current.onMarkRead(activeEvent, markUnread);
      } else if (key === "e") {
        e.preventDefault();
        setFocusedEventId(adjacentEventId);
        void triageStateRef.current.onArchive(activeEvent, activeEvent.archivedAt === null);
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  return { focusedEventId, setFocusedEventId };
}
