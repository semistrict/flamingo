import type { DragEvent } from "react";
import { Plus, Search } from "lucide-react";
import type {
  DatabaseFolder,
  DatabaseMeta,
  DatabaseTemplateInfo,
} from "@flamingo/protocol";
import type { ConsoleDatabaseItem } from "@/server/console-fns.ts";
import type {
  DatabaseFilterKey,
  DatabaseSortKey,
  WorkspaceSearch,
} from "@/components/console-ux-helpers.ts";
import { DatabaseCard, FeaturedTemplateCard } from "@/components/home/database-card";
import { DatabaseToolbar } from "@/components/home/database-toolbar";
import { StarterEmptyStateStrip } from "@/components/home/starter-gallery";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  databaseSitePath,
  templateId,
  type ActiveSelection,
  type FilterChipCounts,
  type ViewHeader,
} from "@/components/home/home-helpers";

export interface DatabaseListProps {
  orgId: string;
  currentUserId: string;
  isOrgAdmin: boolean;
  isGuest: boolean;
  sessionId?: string | null;
  referenceNowMs: number;
  selection: ActiveSelection;
  activeFolder: DatabaseFolder | null;
  viewHeader: ViewHeader;
  databases: ConsoleDatabaseItem[];
  viewDatabases: ConsoleDatabaseItem[];
  filteredDatabases: ConsoleDatabaseItem[];
  filteredFeaturedTemplates: DatabaseTemplateInfo[];
  totalMatchesAcrossAll: number;
  folders: DatabaseFolder[];
  folderById: Map<string, DatabaseFolder>;
  ownTemplatesByDbId: Map<string, DatabaseTemplateInfo>;
  sort: DatabaseSortKey;
  activeFilters: readonly DatabaseFilterKey[];
  filterCounts: FilterChipCounts;
  filter: string;
  filterSearch: WorkspaceSearch;
  newDbIds: Set<string>;
  movingDbIds: Set<string>;
  starringDbIds: Set<string>;
  draggedDbId: string | null;
  onSortChange: (nextSort: DatabaseSortKey) => void;
  onToggleFilter: (key: DatabaseFilterKey) => void;
  onClearFilters: (opts?: { includeQuery?: boolean }) => void;
  onFilterChange: (nextFilter: string) => void;
  onSelect: (next: ActiveSelection) => void;
  onCreateDatabase: (presetTemplate?: string) => void;
  onStarterInstalled: (created: DatabaseMeta) => void;
  onDragStart: (e: DragEvent<HTMLDivElement>, dbId: string) => void;
  onDragEnd: () => void;
  onOpenSite: (db: ConsoleDatabaseItem) => void;
  onRename: (db: ConsoleDatabaseItem) => void;
  onToggleStar: (db: ConsoleDatabaseItem) => void;
  onClone: (db: ConsoleDatabaseItem) => void;
  onDelete: (db: ConsoleDatabaseItem) => void;
  onMoveFolder: (db: ConsoleDatabaseItem, folderId: string | null) => void;
}

export function DatabaseList({
  orgId,
  currentUserId,
  isOrgAdmin,
  isGuest,
  sessionId,
  referenceNowMs,
  selection,
  activeFolder,
  viewHeader,
  databases,
  viewDatabases,
  filteredDatabases,
  filteredFeaturedTemplates,
  totalMatchesAcrossAll,
  folders,
  folderById,
  ownTemplatesByDbId,
  sort,
  activeFilters,
  filterCounts,
  filter,
  filterSearch,
  newDbIds,
  movingDbIds,
  starringDbIds,
  draggedDbId,
  onSortChange,
  onToggleFilter,
  onClearFilters,
  onFilterChange,
  onSelect,
  onCreateDatabase,
  onStarterInstalled,
  onDragStart,
  onDragEnd,
  onOpenSite,
  onRename,
  onToggleStar,
  onClone,
  onDelete,
  onMoveFolder,
}: DatabaseListProps) {
  const isDatabasesView = selection.kind === "magic" && selection.view === "databases";
  const isTemplatesView = selection.kind === "magic" && selection.view === "templates";
  const showToolbar = databases.length > 0 && (isDatabasesView || selection.kind === "folder");
  const hasActiveFilters = activeFilters.length > 0;
  const hasQuery = filter.trim().length > 0;

  return (
    <>
      {/* Inline Sort & Filter Toolbar on `/` Databases view and inside Folders */}
      {showToolbar ? (
        <DatabaseToolbar
          query={filter}
          searchPlaceholder={
            selection.kind === "folder" && activeFolder
              ? `Filter in ${activeFolder.name}…`
              : "Filter databases…"
          }
          sort={sort}
          activeFilters={activeFilters}
          filterCounts={filterCounts}
          showUnfiledFilter={isDatabasesView && folders.length > 0}
          onQueryChange={onFilterChange}
          onSortChange={onSortChange}
          onToggleFilter={onToggleFilter}
          onClearFilters={() => onClearFilters()}
        />
      ) : (
        (databases.length > 5 || filter.length > 0) && (
          <div className="relative mb-5 max-w-sm">
            <Search className="pointer-events-none absolute top-2.5 left-3 size-4 text-muted-foreground" />
            <Input
              value={filter}
              onChange={(e) => onFilterChange(e.target.value)}
              placeholder="Filter databases…"
              aria-label="Filter databases"
              className="pl-9"
            />
          </div>
        )
      )}

      {/* Database Cards or Empty States */}
      {databases.length === 0 ? (
        <StarterEmptyStateStrip
          orgId={orgId}
          sessionId={sessionId}
          onCreateBlank={() => onCreateDatabase()}
          onInstalled={onStarterInstalled}
        />
      ) : filteredDatabases.length === 0 && filteredFeaturedTemplates.length === 0 ? (
        hasActiveFilters || hasQuery ? (
          <div className="rounded-xl border border-border bg-card/50 px-5 py-10 text-center text-sm text-muted-foreground">
            <p>
              {hasQuery ? (
                <>
                  No databases in <strong className="text-foreground">{viewHeader.title}</strong>{" "}
                  match &ldquo;{filter}&rdquo;
                  {hasActiveFilters ? " with the selected filters." : "."}
                </>
              ) : (
                <>
                  No databases in <strong className="text-foreground">{viewHeader.title}</strong>{" "}
                  match the selected filters.
                </>
              )}
            </p>
            <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
              <Button
                size="sm"
                variant="outline"
                onClick={() => onClearFilters({ includeQuery: true })}
              >
                Clear filters
              </Button>
              {!isDatabasesView && totalMatchesAcrossAll > 0 && hasQuery && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => onSelect({ kind: "magic", view: "databases" })}
                >
                  Show {totalMatchesAcrossAll}{" "}
                  {totalMatchesAcrossAll === 1 ? "match" : "matches"} in Databases
                </Button>
              )}
            </div>
          </div>
        ) : viewDatabases.length === 0 ? (
          <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-border bg-card/40 px-6 py-12 text-center">
            <p className="text-sm font-medium text-foreground">{viewHeader.subtitle}</p>
            {selection.kind === "folder" && activeFolder ? (
              <>
                <p className="mt-1 max-w-sm text-xs text-muted-foreground">
                  Create a database here, or move an existing one from Databases into{" "}
                  {activeFolder.name}.
                </p>
                <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
                  <Button size="sm" onClick={() => onCreateDatabase()}>
                    <Plus className="size-3.5" />
                    <span>New database in {activeFolder.name}</span>
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => onSelect({ kind: "magic", view: "databases" })}
                  >
                    Browse all databases
                  </Button>
                </div>
              </>
            ) : (
              <Button
                size="sm"
                variant="outline"
                className="mt-4"
                onClick={() => onSelect({ kind: "magic", view: "databases" })}
              >
                View all databases
              </Button>
            )}
          </div>
        ) : null
      ) : (
        <div className="space-y-8">
          {filteredDatabases.length > 0 && (
            <div className="grid grid-cols-1 items-stretch gap-5 md:grid-cols-[repeat(2,minmax(0,1fr))]">
              {filteredDatabases.map((db) => (
                <DatabaseCard
                  key={db.id}
                  db={db}
                  currentUserId={currentUserId}
                  canManage={!isGuest && (db.ownerId === currentUserId || isOrgAdmin)}
                  isOrgAdmin={isOrgAdmin}
                  isGuest={isGuest}
                  sessionId={sessionId}
                  referenceNowMs={referenceNowMs}
                  folders={folders}
                  dbFolder={db.folderId ? (folderById.get(db.folderId) ?? null) : null}
                  ownTemplate={ownTemplatesByDbId.get(db.id) ?? null}
                  siteHref={
                    db.hasSite ? databaseSitePath(orgId, db.id, db.siteRoute, db.siteUrl) : null
                  }
                  showFolderBadge={selection.kind === "magic"}
                  inTemplatesView={isTemplatesView}
                  inOpenedView={showToolbar && sort === "opened"}
                  inEditedView={showToolbar && sort === "edited"}
                  isNew={newDbIds.has(db.id)}
                  isMoving={movingDbIds.has(db.id)}
                  isStarring={starringDbIds.has(db.id)}
                  isDragged={draggedDbId === db.id}
                  folderSearch={filterSearch}
                  onDragStart={onDragStart}
                  onDragEnd={onDragEnd}
                  onOpenSite={onOpenSite}
                  onRename={onRename}
                  onToggleStar={onToggleStar}
                  onUseTemplate={onCreateDatabase}
                  onClone={onClone}
                  onDelete={onDelete}
                  onMoveFolder={onMoveFolder}
                />
              ))}
            </div>
          )}

          {filteredFeaturedTemplates.length > 0 && (
            <div className="space-y-3">
              {filteredDatabases.length > 0 && (
                <h2 className="text-xs font-semibold tracking-wider text-muted-foreground uppercase">
                  Featured templates
                </h2>
              )}
              <div className="grid grid-cols-1 items-stretch gap-5 md:grid-cols-[repeat(2,minmax(0,1fr))]">
                {filteredFeaturedTemplates.map((tmpl) => {
                  const ref = templateId(tmpl);
                  return (
                    <FeaturedTemplateCard
                      key={ref}
                      template={tmpl}
                      templateRef={ref}
                      onUseTemplate={onCreateDatabase}
                    />
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}
    </>
  );
}
