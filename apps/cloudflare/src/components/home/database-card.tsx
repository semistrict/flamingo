import type { DragEvent } from "react";
import { Link } from "@tanstack/react-router";
import {
  ArrowRight,
  Bot,
  Copy,
  CopyPlus,
  ExternalLink,
  Folder,
  History,
  LayoutTemplate,
  MoreHorizontal,
  Pencil,
  PenLine,
  Sparkles,
  Star,
  Trash2,
} from "lucide-react";
import type { DatabaseFolder, DatabaseTemplateInfo } from "@flamingo/protocol";
import type { ConsoleDatabaseItem } from "@/server/console-fns.ts";
import type { WorkspaceSearch } from "@/components/console-ux-helpers.ts";
import { CopyableId } from "@/components/copyable-id";
import { ShareDatabasePopover } from "@/components/home/share-database-popover";
import { SitePreviewThumbnail } from "@/components/site-preview-thumbnail";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
} from "@/components/ui/menu";
import { SelectField } from "@/components/ui/select";
import { formatActorLabel, formatRelativeTime } from "@/lib/relative-time.ts";

export interface DatabaseCardProps {
  db: ConsoleDatabaseItem;
  currentUserId: string;
  canManage: boolean;
  isOrgAdmin: boolean;
  isGuest?: boolean;
  sessionId?: string | null;
  referenceNowMs: number;
  folders: DatabaseFolder[];
  dbFolder: DatabaseFolder | null;
  ownTemplate: DatabaseTemplateInfo | null;
  siteHref: string | null;
  showFolderBadge: boolean;
  inTemplatesView: boolean;
  inOpenedView: boolean;
  inEditedView: boolean;
  editedScope: "all" | "mine";
  isNew: boolean;
  isMoving: boolean;
  isStarring: boolean;
  isDragged: boolean;
  folderSearch: WorkspaceSearch;
  onDragStart: (e: DragEvent<HTMLDivElement>, dbId: string) => void;
  onDragEnd: () => void;
  onOpenSite: (db: ConsoleDatabaseItem) => void;
  onRename: (db: ConsoleDatabaseItem) => void;
  onToggleStar: (db: ConsoleDatabaseItem) => void;
  onUseTemplate: (templateRef: string) => void;
  onClone: (db: ConsoleDatabaseItem) => void;
  onDelete: (db: ConsoleDatabaseItem) => void;
  onMoveFolder: (db: ConsoleDatabaseItem, folderId: string | null) => void;
}

export function DatabaseCard({
  db,
  currentUserId,
  canManage,
  isOrgAdmin,
  isGuest = false,
  sessionId,
  referenceNowMs,
  folders,
  dbFolder,
  ownTemplate,
  siteHref,
  showFolderBadge,
  inTemplatesView,
  inOpenedView,
  inEditedView,
  editedScope,
  isNew,
  isMoving,
  isStarring,
  isDragged,
  folderSearch,
  onDragStart,
  onDragEnd,
  onOpenSite,
  onRename,
  onToggleStar,
  onUseTemplate,
  onClone,
  onDelete,
  onMoveFolder,
}: DatabaseCardProps) {
  const editActor = formatActorLabel(db.lastEditedBy, currentUserId);
  const editedTime = formatRelativeTime(
    inEditedView && editedScope === "mine"
      ? db.lastEditedByMeAt
      : (db.updatedAt ?? db.siteUpdatedAt ?? db.createdAt),
    referenceNowMs,
  );
  const openedTime = formatRelativeTime(db.lastOpenedAt, referenceNowMs);

  return (
    <div
      draggable={folders.length > 0}
      onDragStart={(e) => onDragStart(e, db.id)}
      onDragEnd={onDragEnd}
      className={`group flex min-w-0 flex-col overflow-hidden rounded-xl border transition-colors ${
        isDragged
          ? "border-primary/60 opacity-60"
          : isNew
            ? "border-emerald-500/45 bg-emerald-500/5"
            : "border-border/85 bg-card/80 hover:border-primary/40 hover:bg-card"
      }`}
    >
      {siteHref && (
        <SitePreviewThumbnail
          databaseId={db.id}
          databaseName={db.name}
          siteHref={siteHref}
          siteRoute={db.siteRoute}
          previewVersion={db.sitePreviewVersion}
          previewCached={db.sitePreviewCached}
          onOpen={() => onOpenSite(db)}
        />
      )}

      <div className="flex min-w-0 flex-1 flex-col justify-between gap-4 p-4 sm:p-5">
        <div className="min-w-0 space-y-1.5">
          <div className="flex min-w-0 items-start justify-between gap-2">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <Link
                to="/databases/$databaseId"
                params={{ databaseId: db.id }}
                className="truncate text-base font-semibold text-foreground transition-colors hover:text-primary"
              >
                {db.name}
              </Link>
              <button
                type="button"
                onClick={() => onRename(db)}
                title={`Rename ${db.name}`}
                aria-label={`Rename database ${db.name}`}
                className="inline-flex size-5 items-center justify-center rounded text-muted-foreground/70 opacity-0 transition-opacity hover:bg-accent hover:text-foreground group-focus-within:opacity-100 group-hover:opacity-100"
              >
                <Pencil className="size-3" />
              </button>
              {ownTemplate && (
                <Badge variant="secondary" className="text-[11px]">
                  <LayoutTemplate className="size-3" />
                  Template
                </Badge>
              )}
              {showFolderBadge && dbFolder && (
                <Link
                  to="/folders/$folderId"
                  params={{ folderId: dbFolder.id }}
                  search={folderSearch}
                  className="inline-flex max-w-[140px] items-center gap-1 rounded-md border border-border/80 bg-muted/60 px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground"
                >
                  <Folder className="size-3 shrink-0" />
                  <span className="truncate">{dbFolder.name}</span>
                </Link>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-0.5">
              <button
                type="button"
                disabled={isStarring}
                onClick={() => onToggleStar(db)}
                title={db.starred ? `Unstar ${db.name}` : `Star ${db.name}`}
                aria-label={db.starred ? `Unstar database ${db.name}` : `Star database ${db.name}`}
                aria-pressed={db.starred}
                className={`inline-flex size-7 shrink-0 items-center justify-center rounded-md transition-all hover:bg-accent ${
                  db.starred
                    ? "text-amber-500 opacity-100 dark:text-amber-400"
                    : "text-muted-foreground/70 opacity-100 hover:text-amber-500 sm:opacity-0 sm:group-focus-within:opacity-100 sm:group-hover:opacity-100 dark:hover:text-amber-300"
                }`}
              >
                <Star
                  className={`size-4 ${db.starred ? "fill-amber-500 dark:fill-amber-400" : ""}`}
                />
              </button>
              {!isGuest && (
                <Menu>
                  <MenuTrigger
                    render={
                      <button
                        type="button"
                        aria-label={`More actions for ${db.name}`}
                        title={`More actions for ${db.name}`}
                        className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground/80 transition-colors hover:bg-accent hover:text-foreground"
                      />
                    }
                  >
                    <MoreHorizontal className="size-4" />
                  </MenuTrigger>
                  <MenuContent align="end">
                    {canManage && (
                      <MenuItem onClick={() => onRename(db)}>
                        <Pencil className="size-3.5" />
                        <span>Rename database…</span>
                      </MenuItem>
                    )}
                    <MenuItem onClick={() => onClone(db)}>
                      <Copy className="size-3.5" />
                      <span>Clone database…</span>
                    </MenuItem>
                    {canManage && (
                      <>
                        <MenuSeparator />
                        <MenuItem variant="destructive" onClick={() => onDelete(db)}>
                          <Trash2 className="size-3.5" />
                          <span>Delete database…</span>
                        </MenuItem>
                      </>
                    )}
                  </MenuContent>
                </Menu>
              )}
            </div>
          </div>

          {inTemplatesView && ownTemplate?.description && (
            <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">
              {ownTemplate.description}
            </p>
          )}

          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-muted-foreground">
            <CopyableId value={db.id} label="database ID" />
            {inOpenedView && openedTime ? (
              <>
                <span aria-hidden="true">·</span>
                <span className="inline-flex items-center gap-1">
                  <History className="size-3 shrink-0" />
                  <span>
                    Opened
                    {db.lastOpenedSurface === "site"
                      ? " in site"
                      : db.lastOpenedSurface === "inspector"
                        ? " in inspector"
                        : ""}{" "}
                    {openedTime}
                  </span>
                </span>
              </>
            ) : editedTime ? (
              <>
                <span aria-hidden="true">·</span>
                <span className="inline-flex min-w-0 items-center gap-1">
                  {editActor?.isAgent ? (
                    <Bot className="size-3 shrink-0 text-primary/80" />
                  ) : (
                    <PenLine className="size-3 shrink-0" />
                  )}
                  <span className="truncate">
                    {db.lastEditSummary
                      ? `${db.lastEditSummary} · ${editedTime}`
                      : `Edited ${editedTime}`}
                    {inEditedView && editActor && editedScope === "all"
                      ? ` by ${editActor.label}`
                      : ""}
                  </span>
                </span>
              </>
            ) : null}
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-3">
          <div className="flex flex-wrap items-center gap-2">
            {ownTemplate && (
              <Button
                size="sm"
                variant={inTemplatesView ? "default" : "outline"}
                onClick={() => onUseTemplate(`${ownTemplate.orgId}/${ownTemplate.databaseId}`)}
              >
                <CopyPlus className="size-3.5" />
                <span>Use template</span>
              </Button>
            )}
            <Button
              size="sm"
              variant="secondary"
              render={<Link to="/databases/$databaseId" params={{ databaseId: db.id }} />}
            >
              <span>Open</span>
              <ArrowRight className="size-3.5" />
            </Button>
            {canManage && (
              <ShareDatabasePopover
                databaseId={db.id}
                databaseName={db.name}
                currentUserId={currentUserId}
                isOrgAdmin={isOrgAdmin}
                sessionId={sessionId}
                triggerVariant="ghost"
                triggerSize="sm"
              />
            )}
            <Button
              size="sm"
              variant="ghost"
              onClick={() => onClone(db)}
              title={`Clone ${db.name}`}
              aria-label={`Clone database ${db.name}`}
            >
              <Copy className="size-3.5" />
              <span>Clone</span>
            </Button>
            {folders.length > 0 && (
              <SelectField
                aria-label={`Folder for ${db.name}`}
                size="sm"
                className="h-7 w-32 max-w-[140px]"
                value={dbFolder?.id ?? ""}
                disabled={isMoving}
                onValueChange={(next) => onMoveFolder(db, next || null)}
                options={[
                  { value: "", label: "Unfiled" },
                  ...folders.map((f) => ({ value: f.id, label: f.name })),
                ]}
              />
            )}
          </div>
          {siteHref && (
            <a
              href={siteHref}
              target="_blank"
              rel="noreferrer"
              onClick={() => onOpenSite(db)}
              className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground transition-colors hover:text-primary"
            >
              <span>Live site</span>
              <ExternalLink className="size-3" />
            </a>
          )}
        </div>
      </div>
    </div>
  );
}

export function FeaturedTemplateCard({
  template,
  templateRef,
  onUseTemplate,
}: {
  template: DatabaseTemplateInfo;
  templateRef: string;
  onUseTemplate: (ref: string) => void;
}) {
  return (
    <div className="flex min-w-0 flex-col justify-between gap-4 rounded-xl border border-border/85 bg-card/80 p-4 transition-colors hover:border-primary/40 hover:bg-card sm:p-5">
      <div className="min-w-0 space-y-1.5">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="truncate text-base font-semibold text-foreground">
            {template.title}
          </span>
          <Badge variant="secondary" className="text-[11px]">
            <Sparkles className="size-3" />
            Featured
          </Badge>
        </div>
        {template.description && (
          <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">
            {template.description}
          </p>
        )}
        <div className="flex min-w-0 items-center">
          <CopyableId value={templateRef} label="template ID" />
        </div>
      </div>

      <div className="flex items-center justify-between gap-2 border-t border-border/60 pt-3">
        <Button size="sm" onClick={() => onUseTemplate(templateRef)}>
          <CopyPlus className="size-3.5" />
          <span>Use template</span>
        </Button>
      </div>
    </div>
  );
}
