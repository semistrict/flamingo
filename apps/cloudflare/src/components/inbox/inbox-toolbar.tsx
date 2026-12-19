import { useMemo } from "react";
import { Archive, CheckCheck, RefreshCw } from "lucide-react";
import type { InboxEvent, InboxEventKind, InboxFilter } from "@flamingo/protocol";
import {
  INBOX_CATEGORY_OPTIONS,
  unreadCountForInboxCategory,
  visibleInboxCategoryOptions,
  type InboxCategory,
} from "@/lib/inbox-categories.ts";
import type { ConsoleDatabaseItem } from "@/server/console-fns.ts";
import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";

const INBOX_FILTER_TABS: readonly { id: InboxFilter; label: string }[] = [
  { id: "unread", label: "Unread" },
  { id: "all", label: "All" },
  { id: "archived", label: "Archived" },
];

export interface InboxToolbarProps {
  filter: InboxFilter;
  onFilterChange: (filter: InboxFilter) => void;
  categoryFilter: InboxCategory;
  onCategoryFilterChange: (category: InboxCategory) => void;
  events: readonly InboxEvent[];
  unreadCount: number;
  unreadByKind?: Partial<Record<InboxEventKind, number>> | null;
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
  events,
  unreadCount,
  unreadByKind,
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
  const categorySelectOptions = useMemo(
    () =>
      visibleInboxCategoryOptions({
        events,
        unreadByKind,
        activeCategory: categoryFilter,
      }).map((opt) => {
        const count = unreadCountForInboxCategory(unreadByKind, opt.value);
        return count > 0 ? { ...opt, label: `${opt.label} (${count})` } : opt;
      }),
    [events, unreadByKind, categoryFilter],
  );
  const dbName = selectedDatabase?.name ?? "selected database";
  const isCategoryScoped = categoryFilter !== "all";
  const categoryLabel =
    INBOX_CATEGORY_OPTIONS.find((opt) => opt.value === categoryFilter)?.label ?? categoryFilter;
  const markAllLabel = isCategoryScoped
    ? `Mark ${categoryLabel} read`
    : databaseFilter
      ? "Mark database read"
      : "Mark all read";
  const markAllTitle = isCategoryScoped
    ? databaseFilter
      ? `Mark all unread ${categoryLabel} items in ${dbName} as read`
      : `Mark all unread ${categoryLabel} items as read`
    : databaseFilter
      ? `Mark all unread items in ${dbName} as read`
      : "Mark all unread inbox items as read";
  const archiveReadLabel = isCategoryScoped
    ? `Archive read ${categoryLabel}`
    : databaseFilter
      ? "Archive database read"
      : "Archive read";
  const archiveReadTitle = isCategoryScoped
    ? databaseFilter
      ? `Archive all read ${categoryLabel} items in ${dbName}`
      : `Archive all read ${categoryLabel} items`
    : databaseFilter
      ? `Archive all read items in ${dbName}`
      : "Archive all read inbox items";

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
                  <span className="rounded-full bg-primary/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-primary dark:bg-primary/20 dark:text-primary">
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
          className="w-52 max-w-[230px]"
          value={categoryFilter}
          onValueChange={onCategoryFilterChange}
          options={categorySelectOptions}
        />
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <span
          className="inline-flex items-center gap-1.5 rounded-full border border-border/75 bg-card/60 px-2.5 py-1 text-[11px] text-muted-foreground"
          title="Inbox streams comments, @mentions, access requests, and direct notifications live"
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
            title={markAllTitle}
          >
            <CheckCheck className="size-3.5" />
            <span>{markAllLabel}</span>
          </Button>
        )}
        {filter === "all" && hasReadEvents && (
          <Button
            size="sm"
            variant="ghost"
            disabled={busyAction}
            onClick={onArchiveRead}
            title={archiveReadTitle}
          >
            <Archive className="size-3.5" />
            <span>{archiveReadLabel}</span>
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
