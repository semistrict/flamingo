import {
  Archive,
  ArchiveRestore,
  Bell,
  BellOff,
  Bot,
  Check,
  ExternalLink,
  MailOpen,
  User,
} from "lucide-react";
import type { InboxEvent } from "@flamingo/protocol";
import type { ConsoleDatabaseItem } from "@/server/console-fns.ts";
import { formatActorLabel, formatRelativeTime } from "@/lib/relative-time.ts";
import { Badge } from "@/components/ui/badge";
import { eventAppearance } from "./inbox-helpers";

export interface InboxEventRowProps {
  event: InboxEvent;
  currentUserId: string;
  database: ConsoleDatabaseItem | null;
  nowMs: number;
  isFocused: boolean;
  hasActiveFocus: boolean;
  onHoverFocus: (eventId: string) => void;
  onOpen: (event: InboxEvent) => void;
  onMarkRead: (event: InboxEvent, unread: boolean) => void;
  onArchive: (event: InboxEvent, archived: boolean) => void;
  onToggleMute: (databaseId: string, muted: boolean) => void;
}

export function InboxEventRow({
  event,
  currentUserId,
  database,
  nowMs,
  isFocused,
  hasActiveFocus,
  onHoverFocus,
  onOpen,
  onMarkRead,
  onArchive,
  onToggleMute,
}: InboxEventRowProps) {
  const appearance = eventAppearance(event.kind);
  const Icon = appearance.icon;
  const isUnread = event.readAt === null && event.archivedAt === null;
  const actor = formatActorLabel(event.actor, currentUserId);
  const dbName = database?.name ?? event.databaseName;
  const isMuted = Boolean(database?.muted);
  const isExternalSite = Boolean(event.href?.startsWith("/sites/"));

  return (
    <div
      data-inbox-event-id={event.id}
      data-focused={isFocused ? "true" : undefined}
      onMouseEnter={() => {
        if (hasActiveFocus) onHoverFocus(event.id);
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
        onClick={() => onOpen(event)}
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
              {actor.isAgent ? <Bot className="size-3 text-primary/80" /> : <User className="size-3" />}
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
            onClick={() => onMarkRead(event, !isUnread)}
            title={isUnread ? "Mark as read" : "Mark as unread"}
            aria-label={isUnread ? "Mark as read" : "Mark as unread"}
            className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            {isUnread ? <Check className="size-3.5" /> : <MailOpen className="size-3.5" />}
          </button>
        )}
        <button
          type="button"
          onClick={() => onArchive(event, event.archivedAt === null)}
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
        {event.databaseId && database && (
          <button
            type="button"
            onClick={() => onToggleMute(database.id, !isMuted)}
            title={
              isMuted
                ? `Unmute notifications for ${database.name}`
                : `Mute notifications for ${database.name}`
            }
            aria-label={
              isMuted
                ? `Unmute notifications for ${database.name}`
                : `Mute notifications for ${database.name}`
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
}
