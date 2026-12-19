import { Archive, CheckCheck, RefreshCw } from "lucide-react";
import type { InboxFilter } from "@flamingo/protocol";
import { INBOX_CATEGORY_OPTIONS, type InboxCategory } from "@/lib/inbox-categories.ts";
import type { ConsoleDatabaseItem } from "@/server/console-fns.ts";
import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";

const INBOX_FILTER_TABS: readonly { id: InboxFilter; label: string }[] = [
  { id: "unread", label: "Unread" },
  { id: "all", label: "All activity" },
  { id: "archived", label: "Archived" },
];

const INBOX_CATEGORY_SELECT_OPTIONS = INBOX_CATEGORY_OPTIONS.map((opt) =>
  opt.value === "all" ? { ...opt, label: "All types" } : opt,
);

export interface InboxToolbarProps {
  filter: InboxFilter;
  onFilterChange: (filter: InboxFilter) => void;
  categoryFilter: InboxCategory;
  onCategoryFilterChange: (category: InboxCategory) => void;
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
  categoryFilter,
  onCategoryFilterChange,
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
      <div className="flex flex-wrap items-center gap-2">
        <Tabs
          value={filter}
          onValueChange={(value) => {
            if (value === "unread" || value === "all" || value === "archived") {
              onFilterChange(value);
            }
          }}
          className="gap-0"
        >
          <TabsList aria-label="Filter inbox by status" className="flex-wrap bg-card/70">
            {INBOX_FILTER_TABS.map((tab) => (
              <TabsTrigger key={tab.id} value={tab.id} className="px-2.5 py-1 text-xs">
                <span>{tab.label}</span>
                {tab.id === "unread" && unreadCount > 0 && (
                  <span className="rounded-full bg-primary/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-primary dark:bg-primary/25 dark:text-pink-100">
                    {unreadCount}
                  </span>
                )}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>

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

        <SelectField<InboxCategory>
          aria-label="Filter inbox by category"
          size="sm"
          className="w-48 max-w-[210px]"
          value={categoryFilter}
          onValueChange={onCategoryFilterChange}
          options={INBOX_CATEGORY_SELECT_OPTIONS}
        />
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
