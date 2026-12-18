import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import {
  Archive,
  ArchiveRestore,
  Bell,
  BellOff,
  Bot,
  Check,
  CheckCheck,
  Database,
  ExternalLink,
  Globe,
  History,
  Inbox as InboxIcon,
  KeyRound,
  Loader2,
  MailOpen,
  Plug,
  Puzzle,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  User,
} from "lucide-react";
import type {
  InboxEvent,
  InboxEventKind,
  InboxFilter,
  InboxQueryResponse,
} from "@flamingo/protocol";
import type { ConsoleDatabaseItem } from "@/server/console-fns.ts";
import { dayBucketLabel, formatActorLabel, formatRelativeTime } from "@/lib/relative-time.ts";
import {
  canonicalizeConsoleHref,
  mergeInboxLivePage,
  reconcileInboxEventRollback,
  type InboxListState,
} from "@/components/console-ux-helpers.ts";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select";
import { toastManager } from "@/components/ui/toast";

interface InboxViewProps {
  currentUserId: string;
  databases: ConsoleDatabaseItem[];
  referenceNowMs: number;
  unreadCount: number;
  liveConnected: boolean;
  /** Incrementing signal when the parent live-watcher receives new events. */
  liveVersion: number;
  onUnreadCountChange: (count: number) => void;
  onToggleMute: (databaseId: string, muted: boolean) => Promise<void>;
}

function eventAppearance(kind: InboxEventKind): {
  icon: typeof Bell;
  tone: string;
  label: string;
} {
  switch (kind) {
    case "pages.publish":
    case "pages.delete":
      return {
        icon: Globe,
        tone: "border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300",
        label: "Site",
      };
    case "rules.apply":
      return {
        icon: ShieldCheck,
        tone: "border-sky-500/35 bg-sky-500/12 text-sky-700 dark:text-sky-300",
        label: "Rules",
      };
    case "role.set":
      return {
        icon: KeyRound,
        tone: "border-amber-500/35 bg-amber-500/12 text-amber-700 dark:text-amber-300",
        label: "Access",
      };
    case "checkpoint.create":
    case "checkpoint.rollback":
      return {
        icon: History,
        tone: "border-amber-500/35 bg-amber-500/12 text-amber-700 dark:text-amber-300",
        label: "Checkpoint",
      };
    case "extension.install":
    case "extension.remove":
      return {
        icon: Puzzle,
        tone: "border-violet-500/35 bg-violet-500/12 text-violet-700 dark:text-violet-300",
        label: "Extension",
      };
    case "apis.install":
    case "apis.remove":
    case "bindings.install":
    case "bindings.remove":
    case "connection.manage":
      return {
        icon: Plug,
        tone: "border-cyan-500/35 bg-cyan-500/12 text-cyan-700 dark:text-cyan-300",
        label: "Integration",
      };
    case "notification":
      return {
        icon: Bell,
        tone: "border-primary/45 bg-primary/15 text-primary",
        label: "Notification",
      };
    case "session.start":
      return {
        icon: Sparkles,
        tone: "border-primary/40 bg-primary/12 text-primary",
        label: "Agent",
      };
    default:
      return {
        icon: Database,
        tone: "border-border bg-secondary/70 text-foreground",
        label: "Database",
      };
  }
}

export function InboxView({
  currentUserId,
  databases,
  referenceNowMs,
  unreadCount,
  liveConnected,
  liveVersion,
  onUnreadCountChange,
  onToggleMute,
}: InboxViewProps) {
  const navigate = useNavigate();
  const [filter, setFilter] = useState<InboxFilter>(unreadCount > 0 ? "unread" : "all");
  const [databaseFilter, setDatabaseFilter] = useState<string>("");
  const [listState, setListState] = useState<InboxListState>({
    events: [],
    nextBeforeSeq: null,
    hasLoadedMore: false,
  });
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [busyAction, setBusyAction] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(referenceNowMs);
  const [focusedEventId, setFocusedEventId] = useState<string | null>(null);
  const listContainerRef = useRef<HTMLDivElement>(null);

  const { events, nextBeforeSeq } = listState;

  const filterRef = useRef(filter);
  filterRef.current = filter;
  const databaseFilterRef = useRef(databaseFilter);
  databaseFilterRef.current = databaseFilter;
  const onUnreadCountChangeRef = useRef(onUnreadCountChange);
  onUnreadCountChangeRef.current = onUnreadCountChange;

  const epochRef = useRef(0);
  const requestSeqRef = useRef(0);
  const primaryAbortRef = useRef<AbortController | null>(null);
  const liveAbortRef = useRef<AbortController | null>(null);
  const loadMoreAbortRef = useRef<AbortController | null>(null);
  const lastLiveVersionRef = useRef(liveVersion);

  const dbById = useMemo(() => new Map(databases.map((db) => [db.id, db])), [databases]);
  const selectedDatabase = databaseFilter ? (dbById.get(databaseFilter) ?? null) : null;

  const loadFirstPage = useCallback(async () => {
    const epoch = ++epochRef.current;
    const reqSeq = ++requestSeqRef.current;
    primaryAbortRef.current?.abort();
    liveAbortRef.current?.abort();
    loadMoreAbortRef.current?.abort();
    const controller = new AbortController();
    primaryAbortRef.current = controller;

    setLoading(true);
    setLoadingMore(false);
    setError(null);
    try {
      const params = new URLSearchParams({ filter, limit: "40" });
      if (databaseFilter) params.set("databaseId", databaseFilter);
      const res = await fetch(`/api/console/inbox?${params.toString()}`, {
        headers: { Accept: "application/json" },
        signal: controller.signal,
      });
      const data = (await res.json().catch(() => ({}))) as InboxQueryResponse & {
        error?: { message?: string };
      };
      if (controller.signal.aborted || reqSeq !== requestSeqRef.current || epoch !== epochRef.current) {
        return;
      }
      if (!res.ok) {
        setError(data.error?.message ?? `Failed to load inbox (HTTP ${res.status})`);
        return;
      }
      setNowMs(Date.now());
      setListState({
        events: data.events ?? [],
        nextBeforeSeq: data.nextBeforeSeq ?? null,
        hasLoadedMore: false,
      });
      if (typeof data.unreadCount === "number") {
        onUnreadCountChangeRef.current(data.unreadCount);
      }
    } catch (err) {
      if (controller.signal.aborted || reqSeq !== requestSeqRef.current) return;
      setError(err instanceof Error ? err.message : "Network error");
    } finally {
      if (reqSeq === requestSeqRef.current) {
        setLoading(false);
      }
    }
  }, [filter, databaseFilter]);

  const loadOlderEvents = useCallback(async () => {
    if (nextBeforeSeq === null || loadingMore) return;
    const epoch = epochRef.current;
    loadMoreAbortRef.current?.abort();
    const controller = new AbortController();
    loadMoreAbortRef.current = controller;

    setLoadingMore(true);
    setError(null);
    try {
      const params = new URLSearchParams({
        filter: filterRef.current,
        limit: "40",
        beforeSeq: String(nextBeforeSeq),
      });
      if (databaseFilterRef.current) params.set("databaseId", databaseFilterRef.current);
      const res = await fetch(`/api/console/inbox?${params.toString()}`, {
        headers: { Accept: "application/json" },
        signal: controller.signal,
      });
      const data = (await res.json().catch(() => ({}))) as InboxQueryResponse & {
        error?: { message?: string };
      };
      if (controller.signal.aborted || epoch !== epochRef.current) return;
      if (!res.ok) {
        setError(data.error?.message ?? `Failed to load older inbox items (HTTP ${res.status})`);
        return;
      }
      setNowMs(Date.now());
      setListState((prev) => {
        const existingIds = new Set(prev.events.map((item) => item.id));
        const appended = (data.events ?? []).filter((item) => !existingIds.has(item.id));
        return {
          events: [...prev.events, ...appended],
          nextBeforeSeq: data.nextBeforeSeq ?? null,
          hasLoadedMore: true,
        };
      });
      if (typeof data.unreadCount === "number") {
        onUnreadCountChangeRef.current(data.unreadCount);
      }
    } catch (err) {
      if (controller.signal.aborted || epoch !== epochRef.current) return;
      setError(err instanceof Error ? err.message : "Network error");
    } finally {
      if (epoch === epochRef.current) {
        setLoadingMore(false);
      }
    }
  }, [nextBeforeSeq, loadingMore]);

  useEffect(() => {
    void loadFirstPage();
    return () => {
      primaryAbortRef.current?.abort();
      liveAbortRef.current?.abort();
      loadMoreAbortRef.current?.abort();
    };
  }, [loadFirstPage]);

  // Refresh smoothly when the live watcher reports newly arrived events, without
  // re-running on filter changes or collapsing loaded pagination.
  useEffect(() => {
    if (liveVersion === 0 || liveVersion === lastLiveVersionRef.current) return;
    lastLiveVersionRef.current = liveVersion;

    const epoch = epochRef.current;
    liveAbortRef.current?.abort();
    const controller = new AbortController();
    liveAbortRef.current = controller;

    void (async () => {
      try {
        const params = new URLSearchParams({ filter: filterRef.current, limit: "40" });
        if (databaseFilterRef.current) params.set("databaseId", databaseFilterRef.current);
        const res = await fetch(`/api/console/inbox?${params.toString()}`, {
          headers: { Accept: "application/json" },
          signal: controller.signal,
        });
        const data = (await res.json().catch(() => ({}))) as InboxQueryResponse & {
          error?: { message?: string };
        };
        if (controller.signal.aborted || epoch !== epochRef.current || !res.ok) return;
        setNowMs(Date.now());
        setListState((prev) =>
          mergeInboxLivePage(
            prev.events,
            prev.nextBeforeSeq,
            data.events ?? [],
            data.nextBeforeSeq ?? null,
            prev.hasLoadedMore,
          ),
        );
        if (typeof data.unreadCount === "number") {
          onUnreadCountChangeRef.current(data.unreadCount);
        }
      } catch {
        // Ignore aborted or transient background refresh errors.
      }
    })();
  }, [liveVersion]);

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
        toastManager.add({ title: "Could not archive read events", description: msg, type: "error" });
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
            (item) => item.readAt === null || (activeDbFilter !== "" && item.databaseId !== activeDbFilter),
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

  function handleOpenEvent(event: InboxEvent) {
    if (!event.readAt) {
      void handleMarkRead(event, false);
    }
    if (!event.href) return;
    if (event.href.startsWith("/sites/")) {
      window.open(event.href, "_blank", "noopener,noreferrer");
      return;
    }
    void navigate({ href: canonicalizeConsoleHref(event.href) });
  }

  const canMarkAllRead = databaseFilter
    ? filter === "unread"
      ? events.length > 0
      : unreadCount > 0
    : unreadCount > 0;

  const groupedEvents = useMemo(() => {
    const groups: Array<{ label: string; items: InboxEvent[] }> = [];
    for (const ev of events) {
      const label = dayBucketLabel(ev.ts, nowMs);
      const last = groups.at(-1);
      if (last && last.label === label) {
        last.items.push(ev);
      } else {
        groups.push({ label, items: [ev] });
      }
    }
    return groups;
  }, [events, nowMs]);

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
  }, [focusedEventId]);

  const triageStateRef = useRef({
    events,
    filter,
    focusedEventId,
    handleOpenEvent,
    handleMarkRead,
    handleArchive,
  });
  triageStateRef.current = {
    events,
    filter,
    focusedEventId,
    handleOpenEvent,
    handleMarkRead,
    handleArchive,
  };

  useEffect(() => {
    const isInteractiveTarget = (target: EventTarget | null): boolean => {
      if (!(target instanceof HTMLElement)) return false;
      if (target.isContentEditable) return true;
      const tag = target.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
      if (target.closest('[role="dialog"], [role="alertdialog"], [role="listbox"], [role="menu"]')) {
        return true;
      }
      return false;
    };

    const hasOpenOverlay = (): boolean =>
      Boolean(
        document.querySelector(
          '[data-slot="command-palette"], [data-slot="dialog-content"], [data-slot="alert-dialog-content"], [data-slot="select-content"], [data-slot="menu-content"]',
        ),
      );

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (isInteractiveTarget(e.target) || hasOpenOverlay()) return;
      const { events: items, filter: activeFilter, focusedEventId: activeId } = triageStateRef.current;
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
        triageStateRef.current.handleOpenEvent(activeEvent);
      } else if (key === "r") {
        if (activeEvent.archivedAt !== null) return;
        e.preventDefault();
        const markUnread = activeEvent.readAt !== null;
        if (activeFilter === "unread" && !markUnread) {
          setFocusedEventId(adjacentEventId);
        }
        void triageStateRef.current.handleMarkRead(activeEvent, markUnread);
      } else if (key === "e") {
        e.preventDefault();
        setFocusedEventId(adjacentEventId);
        void triageStateRef.current.handleArchive(activeEvent, activeEvent.archivedAt === null);
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  return (
    <div className="space-y-5">
      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1.5">
          {(
            [
              { id: "unread", label: "Unread", badge: unreadCount },
              { id: "all", label: "All activity" },
              { id: "archived", label: "Archived" },
            ] as const
          ).map((tab) => {
            const active = filter === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setFilter(tab.id)}
                className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors ${
                  active
                    ? "border-primary/50 bg-primary/15 text-foreground"
                    : "border-border/75 bg-card/60 text-muted-foreground hover:text-foreground"
                }`}
              >
                <span>{tab.label}</span>
                {"badge" in tab && tab.badge > 0 && (
                  <span className="rounded-full bg-primary/25 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-primary">
                    {tab.badge}
                  </span>
                )}
              </button>
            );
          })}

          {databases.length > 0 && (
            <SelectField
              aria-label="Filter inbox by database"
              size="sm"
              className="w-44 max-w-[190px]"
              value={databaseFilter}
              onValueChange={setDatabaseFilter}
              options={[
                { value: "", label: "All databases" },
                ...databases.map((db) => ({ value: db.id, label: db.name })),
              ]}
            />
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <span
            className="inline-flex items-center gap-1.5 rounded-full border border-border/75 bg-card/60 px-2.5 py-1 text-[11px] text-muted-foreground"
            title="Inbox streams new workspace and agent events live"
          >
            <span
              className={`size-1.5 rounded-full ${
                liveConnected ? "bg-emerald-400" : "animate-pulse bg-amber-400"
              }`}
            />
            <span>{liveConnected ? "Live" : "Connecting"}</span>
          </span>

          {canMarkAllRead && (
            <Button
              size="sm"
              variant="outline"
              disabled={busyAction}
              onClick={() => void handleMarkAllRead()}
              title={
                databaseFilter
                  ? `Mark all unread items in ${selectedDatabase?.name ?? "selected database"} as read`
                  : "Mark all unread inbox items as read"
              }
            >
              <CheckCheck className="size-3.5" />
              <span>{databaseFilter ? "Mark database read" : "Mark all read"}</span>
            </Button>
          )}
          {filter === "all" && events.some((e) => e.readAt !== null) && (
            <Button
              size="sm"
              variant="ghost"
              disabled={busyAction}
              onClick={() => void handleArchiveRead()}
              title={
                databaseFilter
                  ? `Archive all read items in ${selectedDatabase?.name ?? "selected database"}`
                  : "Archive all read inbox items"
              }
            >
              <Archive className="size-3.5" />
              <span>{databaseFilter ? "Archive database read" : "Archive read"}</span>
            </Button>
          )}
          <Button
            size="sm"
            variant="ghost"
            disabled={loading}
            onClick={() => void loadFirstPage()}
            title="Refresh inbox"
            aria-label="Refresh inbox"
          >
            <RefreshCw className={`size-3.5 ${loading ? "animate-spin" : ""}`} />
          </Button>
        </div>
      </div>

      {error && <Alert variant="destructive">{error}</Alert>}

      {loading ? (
        <div className="flex items-center justify-center gap-2 rounded-2xl border border-border/70 bg-card/40 py-14 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" />
          <span>Loading inbox…</span>
        </div>
      ) : events.length === 0 ? (
        <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-border bg-card/40 px-6 py-14 text-center">
          <div className="mb-3 flex size-11 items-center justify-center rounded-xl border border-border bg-card text-primary">
            <InboxIcon className="size-5" />
          </div>
          <h2 className="text-base font-semibold text-foreground">
            {filter === "unread"
              ? "You're all caught up"
              : filter === "archived"
                ? "No archived items"
                : "No inbox activity yet"}
          </h2>
          <p className="mt-1 max-w-md text-sm text-muted-foreground">
            {filter === "unread"
              ? "Agent updates, collaborator edits, page publishes, role changes, and notifications will stream here live."
              : filter === "archived"
                ? "Events you archive from your inbox appear here."
                : "Updates across your databases, hosted sites, and agents appear here in real time."}
          </p>
          {filter === "unread" && (
            <Button
              size="sm"
              variant="outline"
              className="mt-4"
              onClick={() => setFilter("all")}
            >
              View all activity
            </Button>
          )}
        </div>
      ) : (
        <div ref={listContainerRef} className="space-y-6">
          {groupedEvents.map((group) => (
            <section key={group.label} className="space-y-2">
              <h2 className="px-1 text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                {group.label}
              </h2>
              <div className="divide-y divide-border/60 overflow-hidden rounded-xl border border-border/80 bg-card/70">
                {group.items.map((event) => {
                  const appearance = eventAppearance(event.kind);
                  const Icon = appearance.icon;
                  const isUnread = event.readAt === null && event.archivedAt === null;
                  const isFocused = focusedEventId === event.id;
                  const actor = formatActorLabel(event.actor, currentUserId);
                  const db = event.databaseId ? dbById.get(event.databaseId) : null;
                  const dbName = db?.name ?? event.databaseName;
                  const isMuted = Boolean(db?.muted);
                  const isExternalSite = Boolean(event.href?.startsWith("/sites/"));

                  return (
                    <div
                      key={event.id}
                      data-inbox-event-id={event.id}
                      data-focused={isFocused ? "true" : undefined}
                      onMouseEnter={() => {
                        if (focusedEventId !== null) setFocusedEventId(event.id);
                      }}
                      className={`group flex items-start gap-3 px-4 py-3.5 transition-colors ${
                        isFocused
                          ? "bg-accent/65 ring-2 ring-inset ring-primary/55"
                          : isUnread
                            ? "bg-primary/[0.04] hover:bg-primary/[0.08]"
                            : "hover:bg-card"
                      }`}
                    >
                      {/* Unread indicator + semantic icon */}
                      <div className="relative mt-0.5 shrink-0">
                        <div
                          className={`flex size-8 items-center justify-center rounded-lg border ${appearance.tone}`}
                        >
                          <Icon className="size-4" />
                        </div>
                        {isUnread && (
                          <span
                            className="absolute -top-0.5 -left-0.5 size-2.5 rounded-full border-2 border-card bg-primary"
                            aria-label="Unread"
                          />
                        )}
                      </div>

                      {/* Main clickable content */}
                      <button
                        type="button"
                        onClick={() => handleOpenEvent(event)}
                        disabled={!event.href}
                        className="min-w-0 flex-1 text-left disabled:cursor-default"
                      >
                        <div className="flex flex-wrap items-center gap-2">
                          <span
                            className={`text-sm ${
                              isUnread ? "font-semibold text-foreground" : "font-medium text-foreground/90"
                            }`}
                          >
                            {event.title}
                          </span>
                          {event.repeatCount > 1 && (
                            <Badge variant="secondary" className="font-mono text-[10px]">
                              ×{event.repeatCount}
                            </Badge>
                          )}
                          {dbName && (
                            <Badge variant="outline" className="max-w-[180px] truncate text-[11px] font-normal">
                              {dbName}
                            </Badge>
                          )}
                          {isExternalSite && (
                            <ExternalLink className="size-3 text-muted-foreground opacity-60 group-hover:opacity-100" />
                          )}
                        </div>

                        {event.body && (
                          <p className="mt-0.5 line-clamp-2 text-xs leading-relaxed text-muted-foreground">
                            {event.body}
                          </p>
                        )}

                        <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                          {actor && (
                            <span className="inline-flex items-center gap-1">
                              {actor.isAgent ? (
                                <Bot className="size-3 text-primary/80" />
                              ) : (
                                <User className="size-3" />
                              )}
                              <span>{actor.label}</span>
                            </span>
                          )}
                          {actor && <span aria-hidden="true">·</span>}
                          <span>{appearance.label}</span>
                          <span aria-hidden="true">·</span>
                          <time dateTime={event.createdAt} title={event.createdAt}>
                            {formatRelativeTime(event.createdAt, nowMs)}
                          </time>
                        </div>
                      </button>

                      {/* Row actions */}
                      <div
                        className={`flex shrink-0 items-center gap-1 transition-opacity ${
                          isFocused
                            ? "opacity-100"
                            : "opacity-100 sm:opacity-0 sm:group-focus-within:opacity-100 sm:group-hover:opacity-100"
                        }`}
                      >
                        {event.archivedAt === null && (
                          <button
                            type="button"
                            onClick={() => void handleMarkRead(event, !isUnread)}
                            title={isUnread ? "Mark as read" : "Mark as unread"}
                            aria-label={isUnread ? "Mark as read" : "Mark as unread"}
                            className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                          >
                            {isUnread ? <Check className="size-3.5" /> : <MailOpen className="size-3.5" />}
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => void handleArchive(event, event.archivedAt === null)}
                          title={event.archivedAt === null ? "Archive" : "Move back to inbox"}
                          aria-label={event.archivedAt === null ? "Archive" : "Move back to inbox"}
                          className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                        >
                          {event.archivedAt === null ? (
                            <Archive className="size-3.5" />
                          ) : (
                            <ArchiveRestore className="size-3.5" />
                          )}
                        </button>
                        {event.databaseId && db && (
                          <button
                            type="button"
                            onClick={() => void onToggleMute(db.id, !isMuted)}
                            title={
                              isMuted
                                ? `Unmute notifications for ${db.name}`
                                : `Mute notifications for ${db.name}`
                            }
                            aria-label={
                              isMuted
                                ? `Unmute notifications for ${db.name}`
                                : `Mute notifications for ${db.name}`
                            }
                            className={`inline-flex size-7 items-center justify-center rounded-md transition-colors hover:bg-accent ${
                              isMuted
                                ? "text-amber-600 dark:text-amber-300"
                                : "text-muted-foreground hover:text-foreground"
                            }`}
                          >
                            {isMuted ? <BellOff className="size-3.5" /> : <Bell className="size-3.5" />}
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          ))}

          {nextBeforeSeq !== null && (
            <div className="flex justify-center pt-2">
              <Button
                variant="outline"
                size="sm"
                disabled={loadingMore}
                onClick={() => void loadOlderEvents()}
              >
                {loadingMore ? (
                  <>
                    <Loader2 className="size-3.5 animate-spin" />
                    <span>Loading older…</span>
                  </>
                ) : (
                  <span>Load older events</span>
                )}
              </Button>
            </div>
          )}

          <div className="hidden items-center justify-end gap-3 px-1 text-[11px] text-muted-foreground/80 sm:flex">
            <span>
              <kbd className="rounded border border-border/80 bg-muted/60 px-1 py-0.5 font-mono text-[10px]">
                j
              </kbd>
              /
              <kbd className="rounded border border-border/80 bg-muted/60 px-1 py-0.5 font-mono text-[10px]">
                k
              </kbd>{" "}
              navigate
            </span>
            <span aria-hidden="true">·</span>
            <span>
              <kbd className="rounded border border-border/80 bg-muted/60 px-1 py-0.5 font-mono text-[10px]">
                ↵
              </kbd>{" "}
              open
            </span>
            <span aria-hidden="true">·</span>
            <span>
              <kbd className="rounded border border-border/80 bg-muted/60 px-1 py-0.5 font-mono text-[10px]">
                r
              </kbd>{" "}
              read
            </span>
            <span aria-hidden="true">·</span>
            <span>
              <kbd className="rounded border border-border/80 bg-muted/60 px-1 py-0.5 font-mono text-[10px]">
                e
              </kbd>{" "}
              archive
            </span>
          </div>
        </div>
      )}
    </div>
  );
}
