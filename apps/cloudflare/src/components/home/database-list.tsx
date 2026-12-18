import type { DragEvent } from "react";
import { Plus, Search } from "lucide-react";
import type {
  DatabaseFolder,
  DatabaseMeta,
  DatabaseTemplateInfo,
} from "@flamingo/protocol";
import type { ConsoleDatabaseItem } from "@/server/console-fns.ts";
import type { WorkspaceSearch } from "@/components/console-ux-helpers.ts";
import { DatabaseCard, FeaturedTemplateCard } from "@/components/home/database-card";
import { StarterEmptyStateStrip } from "@/components/home/starter-gallery";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  databaseSitePath,
  templateId,
  type ActiveSelection,
  type HomeCounts,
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
  counts: HomeCounts;
  databases: ConsoleDatabaseItem[];
  viewDatabases: ConsoleDatabaseItem[];
  filteredDatabases: ConsoleDatabaseItem[];
  filteredFeaturedTemplates: DatabaseTemplateInfo[];
  totalMatchesAcrossAll: number;
  folders: DatabaseFolder[];
  folderById: Map<string, DatabaseFolder>;
  ownTemplatesByDbId: Map<string, DatabaseTemplateInfo>;
  editedScope: "all" | "mine";
  filter: string;
  filterSearch: WorkspaceSearch;
  newDbIds: Set<string>;
  movingDbIds: Set<string>;
  starringDbIds: Set<string>;
  draggedDbId: string | null;
  onEditedScopeChange: (scope: "all" | "mine") => void;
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
  counts,
  databases,
  viewDatabases,
  filteredDatabases,
  filteredFeaturedTemplates,
  totalMatchesAcrossAll,
  folders,
  folderById,
  ownTemplatesByDbId,
  editedScope,
  filter,
  filterSearch,
  newDbIds,
  movingDbIds,
  starringDbIds,
  draggedDbId,
  onEditedScopeChange,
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
  const isSelectedMagic = (view: "templates" | "opened" | "edited") =>
    selection.kind === "magic" && selection.view === view;

  return (
    <>
      {/* Scope toggle for Recently Edited */}
      {isSelectedMagic("edited") && (
        <div className="mb-4 flex items-center gap-1.5">
          {(
            [
              { id: "all", label: "All edits", count: counts.edited },
              { id: "mine", label: "Edited by me", count: counts.editedMine },
            ] as const
          ).map((opt) => {
            const active = editedScope === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                onClick={() => onEditedScopeChange(opt.id)}
                className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors ${
                  active
                    ? "border-primary/50 bg-primary/15 text-foreground"
                    : "border-border/75 bg-card/60 text-muted-foreground hover:text-foreground"
                }`}
              >
                <span>{opt.label}</span>
                <span className="font-mono text-[11px] opacity-75">{opt.count}</span>
              </button>
            );
          })}
        </div>
      )}

      {/* Search (shown when helpful) */}
      {(databases.length > 5 || filter.length > 0) && (
        <div className="relative mb-5 max-w-sm">
          <Search className="pointer-events-none absolute top-2.5 left-3 size-4 text-muted-foreground" />
          <Input
            value={filter}
            onChange={(e) => onFilterChange(e.target.value)}
            placeholder={
              selection.kind === "folder" && activeFolder
                ? `Filter in ${activeFolder.name}…`
                : "Filter databases…"
            }
            aria-label="Filter databases"
            className="pl-9"
          />
        </div>
      )}

      {/* Database Cards or Empty States */}
      {databases.length === 0 ? (
        <StarterEmptyStateStrip
          orgId={orgId}
          sessionId={sessionId}
          onCreateBlank={() => onCreateDatabase()}
          onInstalled={onStarterInstalled}
        />
      ) : viewDatabases.length === 0 && filteredFeaturedTemplates.length === 0 ? (
        <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-border bg-card/40 px-6 py-12 text-center">
          <p className="text-sm font-medium text-foreground">{viewHeader.subtitle}</p>
          {selection.kind === "folder" && activeFolder ? (
            <>
              <p className="mt-1 max-w-sm text-xs text-muted-foreground">
                Create a database here, or move an existing one from All databases into{" "}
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
                  onClick={() => onSelect({ kind: "magic", view: "all" })}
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
              onClick={() => onSelect({ kind: "magic", view: "all" })}
            >
              View all databases
            </Button>
          )}
        </div>
      ) : filteredDatabases.length === 0 && filteredFeaturedTemplates.length === 0 ? (
        <div className="rounded-xl border border-border bg-card/50 px-5 py-10 text-center text-sm text-muted-foreground">
          <p>
            No databases in <strong className="text-foreground">{viewHeader.title}</strong> match
            &ldquo;{filter}&rdquo;.
          </p>
          {!(selection.kind === "magic" && selection.view === "all") &&
            totalMatchesAcrossAll > 0 && (
              <Button
                size="sm"
                variant="outline"
                className="mt-3"
                onClick={() => onSelect({ kind: "magic", view: "all" })}
              >
                Show {totalMatchesAcrossAll} {totalMatchesAcrossAll === 1 ? "match" : "matches"} in
                All databases
              </Button>
            )}
        </div>
      ) : (
        <div className="space-y-8">
          {filteredDatabases.length > 0 && (
            <div className="grid items-start gap-4 lg:grid-cols-2">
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
                  inTemplatesView={isSelectedMagic("templates")}
                  inOpenedView={isSelectedMagic("opened")}
                  inEditedView={isSelectedMagic("edited")}
                  editedScope={editedScope}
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
              <div className="grid items-start gap-4 lg:grid-cols-2">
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
