import { useCallback, useEffect, useMemo, useState } from "react";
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
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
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
        tone: "border-emerald-500/35 bg-emerald-500/12 text-emerald-300",
        label: "Site",
      };
    case "rules.apply":
      return {
        icon: ShieldCheck,
        tone: "border-sky-500/35 bg-sky-500/12 text-sky-300",
        label: "Rules",
      };
    case "role.set":
      return {
        icon: KeyRound,
        tone: "border-amber-500/35 bg-amber-500/12 text-amber-300",
        label: "Access",
      };
    case "checkpoint.create":
    case "checkpoint.rollback":
      return {
        icon: History,
        tone: "border-amber-500/35 bg-amber-500/12 text-amber-300",
        label: "Checkpoint",
      };
    case "extension.install":
    case "extension.remove":
      return {
        icon: Puzzle,
        tone: "border-violet-500/35 bg-violet-500/12 text-violet-300",
        label: "Extension",
      };
    case "apis.install":
    case "apis.remove":
    case "bindings.install":
    case "bindings.remove":
    case "connection.manage":
      return {
        icon: Plug,
        tone: "border-cyan-500/35 bg-cyan-500/12 text-cyan-300",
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
  const [events, setEvents] = useState<InboxEvent[]>([]);
  const [nextBeforeSeq, setNextBeforeSeq] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [busyAction, setBusyAction] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(referenceNowMs);

  const dbById = useMemo(() => new Map(databases.map((db) => [db.id, db])), [databases]);

  const fetchEvents = useCallback(
    async (opts: { beforeSeq?: number | null; append?: boolean; silent?: boolean } = {}) => {
      if (opts.append) setLoadingMore(true);
      else if (!opts.silent) setLoading(true);
      setError(null);
      try {
        const params = new URLSearchParams({ filter, limit: "40" });
        if (databaseFilter) params.set("databaseId", databaseFilter);
        if (opts.beforeSeq) params.set("beforeSeq", String(opts.beforeSeq));
        const res = await fetch(`/api/console/inbox?${params.toString()}`, {
          headers: { Accept: "application/json" },
        });
        const data = (await res.json().catch(() => ({}))) as InboxQueryResponse & {
          error?: { message?: string };
        };
        if (!res.ok) {
          setError(data.error?.message ?? `Failed to load inbox (HTTP ${res.status})`);
          return;
        }
        setNowMs(Date.now());
        setEvents((prev) => (opts.append ? [...prev, ...(data.events ?? [])] : (data.events ?? [])));
        setNextBeforeSeq(data.nextBeforeSeq ?? null);
        if (typeof data.unreadCount === "number") {
          onUnreadCountChange(data.unreadCount);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : "Network error");
      } finally {
        setLoading(false);
        setLoadingMore(false);
      }
    },
    [filter, databaseFilter, onUnreadCountChange],
  );

  useEffect(() => {
    void fetchEvents();
  }, [fetchEvents]);

  // Refresh smoothly when the live watcher reports newly arrived events.
  useEffect(() => {
    if (liveVersion > 0) {
      void fetchEvents({ silent: true });
    }
  }, [liveVersion, fetchEvents]);

  async function handleMarkRead(event: InboxEvent, unread = false) {
    const previousEvents = events;
    const nowIso = new Date().toISOString();
    setEvents((prev) => {
      const updated = prev.map((item) =>
        item.id === event.id ? { ...item, readAt: unread ? null : nowIso } : item,
      );
      if (filter === "unread" && !unread) {
        return updated.filter((item) => item.id !== event.id);
      }
      return updated;
    });
    try {
      const res = await fetch("/api/console/inbox/read", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ eventId: event.id, unread }),
      });
      const data = (await res.json().catch(() => ({}))) as { unreadCount?: number };
      if (!res.ok) {
        setEvents(previousEvents);
        return;
      }
      if (typeof data.unreadCount === "number") {
        onUnreadCountChange(data.unreadCount);
      }
    } catch {
      setEvents(previousEvents);
    }
  }

  async function handleMarkAllRead() {
    if (busyAction || unreadCount === 0) return;
    setBusyAction(true);
    try {
      const res = await fetch("/api/console/inbox/read", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ all: true }),
      });
      const data = (await res.json().catch(() => ({}))) as { unreadCount?: number; updated?: number };
      if (!res.ok) {
        toastManager.add({ title: "Could not mark all read", type: "error" });
        return;
      }
      const nowIso = new Date().toISOString();
      onUnreadCountChange(data.unreadCount ?? 0);
      setEvents((prev) =>
        filter === "unread"
          ? []
          : prev.map((item) => (item.readAt ? item : { ...item, readAt: nowIso })),
      );
      toastManager.add({ title: "Marked all inbox items as read", type: "success" });
    } finally {
      setBusyAction(false);
    }
  }

  async function handleArchive(event: InboxEvent, archived = true) {
    const previousEvents = events;
    setEvents((prev) => prev.filter((item) => item.id !== event.id));
    try {
      const res = await fetch("/api/console/inbox/archive", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ eventId: event.id, archived }),
      });
      const data = (await res.json().catch(() => ({}))) as { unreadCount?: number };
      if (!res.ok) {
        setEvents(previousEvents);
        return;
      }
      if (typeof data.unreadCount === "number") {
        onUnreadCountChange(data.unreadCount);
      }
    } catch {
      setEvents(previousEvents);
    }
  }

  async function handleArchiveRead() {
    if (busyAction) return;
    setBusyAction(true);
    try {
      const res = await fetch("/api/console/inbox/archive", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ allRead: true }),
      });
      const data = (await res.json().catch(() => ({}))) as { updated?: number; unreadCount?: number };
      if (!res.ok) {
        toastManager.add({ title: "Could not archive read events", type: "error" });
        return;
      }
      if (typeof data.unreadCount === "number") {
        onUnreadCountChange(data.unreadCount);
      }
      if (filter === "all") {
        setEvents((prev) => prev.filter((item) => item.readAt === null));
      }
      toastManager.add({
        title:
          data.updated && data.updated > 0
            ? `Archived ${data.updated} read ${data.updated === 1 ? "event" : "events"}`
            : "No read events to archive",
        type: "success",
      });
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
    void navigate({ to: event.href as never });
  }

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
            <select
              aria-label="Filter inbox by database"
              value={databaseFilter}
              onChange={(e) => setDatabaseFilter(e.target.value)}
              className="h-8 max-w-[190px] rounded-lg border border-border/75 bg-background/80 px-2.5 text-xs text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground focus:outline-none focus:ring-1 focus:ring-ring"
            >
              <option value="">All databases</option>
              {databases.map((db) => (
                <option key={db.id} value={db.id}>
                  {db.name}
                </option>
              ))}
            </select>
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

          {unreadCount > 0 && (
            <Button
              size="sm"
              variant="outline"
              disabled={busyAction}
              onClick={() => void handleMarkAllRead()}
            >
              <CheckCheck className="size-3.5" />
              <span>Mark all read</span>
            </Button>
          )}
          {filter === "all" && events.some((e) => e.readAt !== null) && (
            <Button
              size="sm"
              variant="ghost"
              disabled={busyAction}
              onClick={() => void handleArchiveRead()}
            >
              <Archive className="size-3.5" />
              <span>Archive read</span>
            </Button>
          )}
          <Button
            size="sm"
            variant="ghost"
            disabled={loading}
            onClick={() => void fetchEvents()}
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
        <div className="space-y-6">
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
                  const actor = formatActorLabel(event.actor, currentUserId);
                  const db = event.databaseId ? dbById.get(event.databaseId) : null;
                  const dbName = db?.name ?? event.databaseName;
                  const isMuted = Boolean(db?.muted);
                  const isExternalSite = Boolean(event.href?.startsWith("/sites/"));

                  return (
                    <div
                      key={event.id}
                      className={`group flex items-start gap-3 px-4 py-3.5 transition-colors ${
                        isUnread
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
                      <div className="flex shrink-0 items-center gap-1 opacity-100 transition-opacity sm:opacity-0 sm:group-focus-within:opacity-100 sm:group-hover:opacity-100">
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
                              isMuted ? "text-amber-300" : "text-muted-foreground hover:text-foreground"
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
                onClick={() => void fetchEvents({ beforeSeq: nextBeforeSeq, append: true })}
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
      )}
    </div>
  );
}
