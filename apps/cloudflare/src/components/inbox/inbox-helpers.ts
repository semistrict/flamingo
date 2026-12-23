import {
  AtSign,
  Bell,
  CheckCircle2,
  Database,
  Globe,
  History,
  KeyRound,
  MessageSquare,
  MessageSquareReply,
  Plug,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import type { InboxEvent, InboxEventKind, InboxFilter } from "@flamingo/protocol";
import { matchesInboxCategory, type InboxCategory } from "@/lib/inbox-categories.ts";
import type { ConsoleDatabaseItem, InitialInboxState } from "@/server/console-fns.ts";
import { dayBucketLabel } from "@/lib/relative-time.ts";

export interface InboxViewProps {
  currentUserId: string;
  databases: ConsoleDatabaseItem[];
  referenceNowMs: number;
  unreadCount: number;
  initialInbox?: InitialInboxState | null;
  liveConnected: boolean;
  /** Incrementing signal when the parent live-watcher receives new events. */
  liveVersion: number;
  onUnreadCountChange: (count: number) => void;
  onToggleMute: (databaseId: string, muted: boolean) => Promise<void>;
}

export interface InboxEventAppearance {
  icon: typeof Bell;
  tone: string;
  label: string;
}

export interface InboxEventGroup {
  label: string;
  items: InboxEvent[];
}

export function eventAppearance(kind: InboxEventKind): InboxEventAppearance {
  switch (kind) {
    case "git.deploy":
    case "site.create":
    case "site.clone":
    case "site.rename":
    case "site.move":
    case "site.delete":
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
    case "comment.mention":
      return {
        icon: AtSign,
        tone: "border-pink-500/40 bg-pink-500/14 text-pink-700 dark:text-pink-300",
        label: "Mention",
      };
    case "comment.reply":
      return {
        icon: MessageSquareReply,
        tone: "border-sky-500/35 bg-sky-500/12 text-sky-700 dark:text-sky-300",
        label: "Reply",
      };
    case "comment.create":
      return {
        icon: MessageSquare,
        tone: "border-violet-500/35 bg-violet-500/12 text-violet-700 dark:text-violet-300",
        label: "Comment",
      };
    case "comment.resolve":
      return {
        icon: CheckCircle2,
        tone: "border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300",
        label: "Resolved",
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

export function filterInboxEventsByCategory(
  events: InboxEvent[],
  category: InboxCategory,
): InboxEvent[] {
  if (category === "all") return events;
  return events.filter((event) => matchesInboxCategory(event.kind, category));
}

export function groupInboxEvents(events: InboxEvent[], nowMs: number): InboxEventGroup[] {
  const groups: InboxEventGroup[] = [];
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
}

export function computeCanMarkAllRead({
  databaseFilter,
  filter,
  eventsCount,
  unreadCount,
}: {
  databaseFilter: string;
  filter: InboxFilter;
  eventsCount: number;
  unreadCount: number;
}): boolean {
  if (!databaseFilter) return unreadCount > 0;
  return filter === "unread" ? eventsCount > 0 : unreadCount > 0;
}
