import { useMemo, useRef, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { Inbox as InboxIcon, Loader2 } from "lucide-react";
import type { InboxEvent, InboxFilter } from "@flamingo/protocol";
import { canonicalizeConsoleHref } from "@/components/console-ux-helpers.ts";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  INBOX_CATEGORY_OPTIONS,
  unreadCountForInboxCategory,
  type InboxCategory,
} from "@/lib/inbox-categories.ts";
import { InboxEventRow } from "./inbox/inbox-event-row";
import {
  computeCanMarkAllRead,
  filterInboxEventsByCategory,
  groupInboxEvents,
  type InboxViewProps,
} from "./inbox/inbox-helpers";
import { InboxToolbar } from "./inbox/inbox-toolbar";
import { useInboxActions } from "./inbox/use-inbox-actions";
import { useInboxFeed } from "./inbox/use-inbox-feed";
import { useInboxKeyboard } from "./inbox/use-inbox-keyboard";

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
  const listContainerRef = useRef<HTMLDivElement>(null);
  const [categoryFilter, setCategoryFilter] = useState<InboxCategory>("all");

  const {
    filter,
    setFilter,
    databaseFilter,
    setDatabaseFilter,
    listState,
    setListState,
    unreadByKind,
    setUnreadByKind,
    loading,
    loadingMore,
    error,
    setError,
    nowMs,
    filterRef,
    databaseFilterRef,
    onUnreadCountChangeRef,
    loadFirstPage,
    loadOlderEvents,
  } = useInboxFeed({
    referenceNowMs,
    initialUnreadCount: unreadCount,
    liveVersion,
    onUnreadCountChange,
  });

  const { events, nextBeforeSeq } = listState;
  const visibleEvents = useMemo(
    () => filterInboxEventsByCategory(events, categoryFilter),
    [events, categoryFilter],
  );
  const dbById = useMemo(() => new Map(databases.map((db) => [db.id, db])), [databases]);
  const selectedDatabase = databaseFilter ? (dbById.get(databaseFilter) ?? null) : null;
  const selectedCategoryLabel =
    INBOX_CATEGORY_OPTIONS.find((opt) => opt.value === categoryFilter)?.label ?? "this category";
  const effectiveUnreadByKind = useMemo(
    () => (unreadCount === 0 ? {} : unreadByKind),
    [unreadCount, unreadByKind],
  );

  const { busyAction, handleMarkRead, handleMarkAllRead, handleArchive, handleArchiveRead } =
    useInboxActions({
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
    });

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

  const { focusedEventId, setFocusedEventId } = useInboxKeyboard({
    events: visibleEvents,
    filter,
    databaseFilter,
    listContainerRef,
    onOpenEvent: handleOpenEvent,
    onMarkRead: handleMarkRead,
    onArchive: handleArchive,
  });

  function handleCategoryFilterChange(next: InboxCategory) {
    setCategoryFilter(next);
    setFocusedEventId(null);
  }

  const hasUnreadVisible = visibleEvents.some((e) => e.readAt === null);
  const canMarkAllRead =
    categoryFilter === "all"
      ? databaseFilter && effectiveUnreadByKind
        ? unreadCountForInboxCategory(effectiveUnreadByKind, "all") > 0
        : computeCanMarkAllRead({
            databaseFilter,
            filter,
            eventsCount: events.length,
            unreadCount,
          })
      : effectiveUnreadByKind
        ? unreadCountForInboxCategory(effectiveUnreadByKind, categoryFilter) > 0
        : hasUnreadVisible;
  const hasReadEvents = visibleEvents.some((e) => e.readAt !== null);
  const groupedEvents = useMemo(
    () => groupInboxEvents(visibleEvents, nowMs),
    [visibleEvents, nowMs],
  );

  return (
    <div className="space-y-5">
      <InboxToolbar
        filter={filter}
        onFilterChange={setFilter}
        categoryFilter={categoryFilter}
        onCategoryFilterChange={handleCategoryFilterChange}
        events={events}
        unreadCount={unreadCount}
        unreadByKind={effectiveUnreadByKind}
        databases={databases}
        databaseFilter={databaseFilter}
        onDatabaseFilterChange={setDatabaseFilter}
        selectedDatabase={selectedDatabase}
        liveConnected={liveConnected}
        canMarkAllRead={canMarkAllRead}
        hasReadEvents={hasReadEvents}
        busyAction={busyAction}
        loading={loading}
        onMarkAllRead={() => void handleMarkAllRead()}
        onArchiveRead={() => void handleArchiveRead()}
        onRefresh={() => void loadFirstPage()}
      />

      {error && <Alert variant="destructive">{error}</Alert>}

      {loading ? (
        <div className="flex items-center justify-center gap-2 rounded-2xl border border-border/70 bg-card/40 py-14 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" />
          <span>Loading inbox…</span>
        </div>
      ) : events.length === 0 ? (
        <InboxEmptyState filter={filter} onViewAll={() => setFilter("all")} />
      ) : visibleEvents.length === 0 ? (
        <div className="space-y-4">
          <InboxCategoryEmptyState
            categoryLabel={selectedCategoryLabel}
            onReset={() => handleCategoryFilterChange("all")}
          />
          {nextBeforeSeq !== null && (
            <div className="flex justify-center pt-1">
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
        </div>
      ) : (
        <div ref={listContainerRef} className="space-y-6">
          {groupedEvents.map((group) => (
            <section key={group.label} className="space-y-2">
              <h2 className="px-1 text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                {group.label}
              </h2>
              <div className="divide-y divide-border/60 overflow-hidden rounded-xl border border-border/80 bg-card/70">
                {group.items.map((event) => (
                  <InboxEventRow
                    key={event.id}
                    event={event}
                    currentUserId={currentUserId}
                    database={event.databaseId ? (dbById.get(event.databaseId) ?? null) : null}
                    nowMs={nowMs}
                    isFocused={focusedEventId === event.id}
                    hasActiveFocus={focusedEventId !== null}
                    onHoverFocus={setFocusedEventId}
                    onOpen={handleOpenEvent}
                    onMarkRead={(ev, unread) => void handleMarkRead(ev, unread)}
                    onArchive={(ev, archived) => void handleArchive(ev, archived)}
                    onToggleMute={(dbId, muted) => void onToggleMute(dbId, muted)}
                  />
                ))}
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

          <InboxKeyboardHints />
        </div>
      )}
    </div>
  );
}

function InboxEmptyState({
  filter,
  onViewAll,
}: {
  filter: InboxFilter;
  onViewAll: () => void;
}) {
  return (
    <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-border bg-card/40 px-6 py-14 text-center">
      <div className="mb-3 flex size-11 items-center justify-center rounded-xl border border-border bg-card text-primary">
        <InboxIcon className="size-5" />
      </div>
      <h2 className="text-base font-semibold text-foreground">
        {filter === "unread"
          ? "You're all caught up"
          : filter === "archived"
            ? "No archived items"
            : "No notifications yet"}
      </h2>
      <p className="mt-1 max-w-md text-sm text-muted-foreground">
        {filter === "unread"
          ? "Comments, @mentions, access requests, role changes, and direct notifications will stream here live."
          : filter === "archived"
            ? "Notifications you archive from your inbox appear here."
            : "Comments, @mentions, access requests, and direct notifications appear here in real time."}
      </p>
      {filter === "unread" && (
        <Button size="sm" variant="outline" className="mt-4" onClick={onViewAll}>
          View all notifications
        </Button>
      )}
    </div>
  );
}

function InboxCategoryEmptyState({
  categoryLabel,
  onReset,
}: {
  categoryLabel: string;
  onReset: () => void;
}) {
  return (
    <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-border bg-card/40 px-6 py-14 text-center">
      <div className="mb-3 flex size-11 items-center justify-center rounded-xl border border-border bg-card text-primary">
        <InboxIcon className="size-5" />
      </div>
      <h2 className="text-base font-semibold text-foreground">No {categoryLabel} events</h2>
      <p className="mt-1 max-w-md text-sm text-muted-foreground">
        There are loaded inbox events, but none match the selected category filter.
      </p>
      <Button size="sm" variant="outline" className="mt-4" onClick={onReset}>
        Reset category filter
      </Button>
    </div>
  );
}

function InboxKeyboardHints() {
  return (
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
  );
}
