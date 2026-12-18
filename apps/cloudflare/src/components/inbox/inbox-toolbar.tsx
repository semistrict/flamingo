import { Archive, CheckCheck, RefreshCw } from "lucide-react";
import type { InboxFilter } from "@flamingo/protocol";
import type { ConsoleDatabaseItem } from "@/server/console-fns.ts";
import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select";

export interface InboxToolbarProps {
  filter: InboxFilter;
  onFilterChange: (filter: InboxFilter) => void;
  unreadCount: number;
  databases: ConsoleDatabaseItem[];
  databaseFilter: string;
  onDatabaseFilterChange: (databaseId: string) => void;
  selectedDatabase: ConsoleDatabaseItem | null;
  liveConnected: boolean;
  canMarkAllRead: boolean;
  hasReadEvents: boolean;
  busyAction: boolean;
  loading: boolean;
  onMarkAllRead: () => void;
  onArchiveRead: () => void;
  onRefresh: () => void;
}

export function InboxToolbar({
  filter,
  onFilterChange,
  unreadCount,
  databases,
  databaseFilter,
  onDatabaseFilterChange,
  selectedDatabase,
  liveConnected,
  canMarkAllRead,
  hasReadEvents,
  busyAction,
  loading,
  onMarkAllRead,
  onArchiveRead,
  onRefresh,
}: InboxToolbarProps) {
  return (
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
              onClick={() => onFilterChange(tab.id)}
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
            onValueChange={onDatabaseFilterChange}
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
            onClick={onMarkAllRead}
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
        {filter === "all" && hasReadEvents && (
          <Button
            size="sm"
            variant="ghost"
            disabled={busyAction}
            onClick={onArchiveRead}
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
          onClick={onRefresh}
          title="Refresh inbox"
          aria-label="Refresh inbox"
        >
          <RefreshCw className={`size-3.5 ${loading ? "animate-spin" : ""}`} />
        </Button>
      </div>
    </div>
  );
}
