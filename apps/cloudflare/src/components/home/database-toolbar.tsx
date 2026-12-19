import { ArrowUpDown, Clock, Folder, Globe, Search, User, X } from "lucide-react";
import type { DatabaseFilterKey, DatabaseSortKey } from "@/components/console-ux-helpers.ts";
import {
  DATABASE_FILTER_LABELS,
  DATABASE_SORT_LABELS,
  type FilterChipCounts,
} from "@/components/home/home-helpers";
import { Input } from "@/components/ui/input";
import { SelectField, type SelectOption } from "@/components/ui/select";

const SORT_OPTIONS: ReadonlyArray<SelectOption<DatabaseSortKey>> = [
  { value: "opened", label: DATABASE_SORT_LABELS.opened },
  { value: "edited", label: DATABASE_SORT_LABELS.edited },
  { value: "newest", label: DATABASE_SORT_LABELS.newest },
  { value: "name", label: DATABASE_SORT_LABELS.name },
];

const FILTER_CHIPS: ReadonlyArray<{
  key: DatabaseFilterKey;
  label: string;
  icon: typeof Globe;
}> = [
  { key: "site", label: DATABASE_FILTER_LABELS.site, icon: Globe },
  { key: "mine", label: DATABASE_FILTER_LABELS.mine, icon: User },
  { key: "recent", label: DATABASE_FILTER_LABELS.recent, icon: Clock },
  { key: "unfiled", label: DATABASE_FILTER_LABELS.unfiled, icon: Folder },
];

export interface DatabaseToolbarProps {
  query: string;
  searchPlaceholder: string;
  sort: DatabaseSortKey;
  activeFilters: readonly DatabaseFilterKey[];
  filterCounts: FilterChipCounts;
  showUnfiledFilter: boolean;
  onQueryChange: (nextQuery: string) => void;
  onSortChange: (nextSort: DatabaseSortKey) => void;
  onToggleFilter: (key: DatabaseFilterKey) => void;
  onClearFilters: () => void;
}

export function DatabaseToolbar({
  query,
  searchPlaceholder,
  sort,
  activeFilters,
  filterCounts,
  showUnfiledFilter,
  onQueryChange,
  onSortChange,
  onToggleFilter,
  onClearFilters,
}: DatabaseToolbarProps) {
  const activeSet = new Set(activeFilters);
  const visibleChips = showUnfiledFilter
    ? FILTER_CHIPS
    : FILTER_CHIPS.filter((chip) => chip.key !== "unfiled");

  return (
    <div className="mb-5 space-y-3">
      {/* Row 1: Search + Base UI Sort Select */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="relative min-w-[200px] flex-1 sm:max-w-sm">
          <Search className="pointer-events-none absolute top-2.5 left-3 size-4 text-muted-foreground" />
          <Input
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
            placeholder={searchPlaceholder}
            aria-label="Filter databases"
            className={query ? "pr-8 pl-9" : "pl-9"}
          />
          {query && (
            <button
              type="button"
              onClick={() => onQueryChange("")}
              aria-label="Clear search"
              title="Clear search"
              className="absolute top-2 right-2 inline-flex size-5 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <X className="size-3.5" />
            </button>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <span className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
            <ArrowUpDown className="size-3.5" />
            <span>Sort</span>
          </span>
          <SelectField
            aria-label="Sort databases"
            size="sm"
            className="w-40"
            value={sort}
            onValueChange={onSortChange}
            options={SORT_OPTIONS}
          />
        </div>
      </div>

      {/* Row 2: Combinable Filter Chips */}
      <div
        role="group"
        aria-label="Filter databases"
        className="flex flex-wrap items-center gap-1.5"
      >
        {visibleChips.map((chip) => {
          const Icon = chip.icon;
          const active = activeSet.has(chip.key);
          const count = filterCounts[chip.key];
          return (
            <button
              key={chip.key}
              type="button"
              aria-pressed={active}
              onClick={() => onToggleFilter(chip.key)}
              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40 ${
                active
                  ? "border-primary/50 bg-primary/15 text-foreground"
                  : "border-border/75 bg-card/60 text-muted-foreground hover:border-border hover:text-foreground"
              }`}
            >
              <Icon className={`size-3.5 shrink-0 ${active ? "text-primary" : ""}`} />
              <span>{chip.label}</span>
              <span className="font-mono text-[11px] opacity-75">{count}</span>
            </button>
          );
        })}

        {activeFilters.length > 0 && (
          <button
            type="button"
            onClick={onClearFilters}
            className="inline-flex items-center gap-1 rounded-full px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            <X className="size-3" />
            <span>Clear filters</span>
          </button>
        )}
      </div>
    </div>
  );
}
