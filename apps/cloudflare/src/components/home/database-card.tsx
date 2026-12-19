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
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuSub,
  MenuSubTrigger,
  MenuTrigger,
} from "@/components/ui/menu";
import { toastManager } from "@/components/ui/toast";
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
    db.updatedAt ?? db.siteUpdatedAt ?? db.createdAt,
    referenceNowMs,
  );
  const openedTime = formatRelativeTime(db.lastOpenedAt, referenceNowMs);

  async function handleCopyId() {
    try {
      await navigator.clipboard.writeText(db.id);
      toastManager.add({ title: "Copied database ID", type: "success" });
    } catch {
      toastManager.add({ title: "Could not copy database ID", type: "error" });
    }
  }

  return (
    <div
      draggable={folders.length > 0}
      onDragStart={(e) => onDragStart(e, db.id)}
      onDragEnd={onDragEnd}
      className={`group @container flex h-full min-w-0 flex-col overflow-hidden rounded-xl border transition-colors ${
        isDragged
          ? "border-primary/60 opacity-60"
          : isNew
            ? "border-emerald-500/45 bg-emerald-500/5"
            : "border-border/85 bg-card/80 hover:border-primary/40 hover:bg-card"
      }`}
    >
      {siteHref && (
        <div className="aspect-video w-full shrink-0 overflow-hidden [&>div]:aspect-auto [&>div]:size-full">
          <SitePreviewThumbnail
            databaseId={db.id}
            databaseName={db.name}
            siteHref={siteHref}
            siteRoute={db.siteRoute}
            previewVersion={db.sitePreviewVersion}
            previewCached={db.sitePreviewCached}
            onOpen={() => onOpenSite(db)}
          />
        </div>
      )}

      <div className="flex min-w-0 flex-1 flex-col gap-2.5 p-4">
        <div className="flex min-w-0 items-center justify-between gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <Link
              to="/databases/$databaseId"
              params={{ databaseId: db.id }}
              className="truncate text-sm font-semibold text-foreground transition-colors hover:text-primary sm:text-base"
            >
              {db.name}
            </Link>
            {ownTemplate && (
              <Badge variant="secondary" className="shrink-0 text-[11px]">
                <LayoutTemplate className="size-3" />
                Template
              </Badge>
            )}
            {showFolderBadge && dbFolder && (
              <Link
                to="/folders/$folderId"
                params={{ folderId: dbFolder.id }}
                search={folderSearch}
                className="inline-flex max-w-[116px] shrink-0 items-center gap-1 rounded-md border border-border/80 bg-muted/60 px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground"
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
              className={`inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md transition-all hover:bg-accent ${
                db.starred
                  ? "text-amber-500 opacity-100 dark:text-amber-400"
                  : "text-muted-foreground/70 opacity-100 hover:text-amber-500 sm:opacity-0 sm:group-focus-within:opacity-100 sm:group-hover:opacity-100 dark:hover:text-amber-300"
              }`}
            >
              <Star
                className={`size-4 ${db.starred ? "fill-amber-500 dark:fill-amber-400" : ""}`}
              />
            </button>

            <Menu>
              <MenuTrigger
                render={
                  <button
                    type="button"
                    aria-label={`More actions for ${db.name}`}
                    title={`More actions for ${db.name}`}
                    className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground/80 transition-colors hover:bg-accent hover:text-foreground"
                  />
                }
              >
                <MoreHorizontal className="size-4" />
              </MenuTrigger>
              <MenuContent align="end" className="min-w-48">
                <MenuItem onClick={() => void handleCopyId()}>
                  <Copy className="size-3.5" />
                  <span>Copy database ID</span>
                </MenuItem>
                {ownTemplate && !inTemplatesView && (
                  <MenuItem
                    onClick={() => onUseTemplate(`${ownTemplate.orgId}/${ownTemplate.databaseId}`)}
                  >
                    <CopyPlus className="size-3.5" />
                    <span>Use template</span>
                  </MenuItem>
                )}
                {!isGuest && (
                  <MenuItem onClick={() => onClone(db)}>
                    <CopyPlus className="size-3.5" />
                    <span>Clone database…</span>
                  </MenuItem>
                )}
                {!isGuest && folders.length > 0 && (
                  <MenuSub>
                    <MenuSubTrigger disabled={isMoving}>
                      <span className="flex items-center gap-2">
                        <Folder className="size-3.5 shrink-0" />
                        <span className="truncate">Move to folder</span>
                      </span>
                    </MenuSubTrigger>
                    <MenuContent side="right" align="start" sideOffset={4} className="min-w-40">
                      <MenuRadioGroup
                        value={dbFolder?.id ?? ""}
                        onValueChange={(next) => onMoveFolder(db, next || null)}
                      >
                        <MenuRadioItem value="">Unfiled</MenuRadioItem>
                        {folders.map((f) => (
                          <MenuRadioItem key={f.id} value={f.id}>
                            <span className="truncate">{f.name}</span>
                          </MenuRadioItem>
                        ))}
                      </MenuRadioGroup>
                    </MenuContent>
                  </MenuSub>
                )}
                {canManage && (
                  <>
                    <MenuSeparator />
                    <MenuItem onClick={() => onRename(db)}>
                      <Pencil className="size-3.5" />
                      <span>Rename database…</span>
                    </MenuItem>
                    <MenuItem variant="destructive" onClick={() => onDelete(db)}>
                      <Trash2 className="size-3.5" />
                      <span>Delete database…</span>
                    </MenuItem>
                  </>
                )}
              </MenuContent>
            </Menu>
          </div>
        </div>

        {inTemplatesView && ownTemplate?.description && (
          <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">
            {ownTemplate.description}
          </p>
        )}

        <div className="flex min-w-0 items-center gap-1.5 truncate text-xs text-muted-foreground">
          {inOpenedView && openedTime ? (
            <>
              <History className="size-3.5 shrink-0 text-muted-foreground/80" />
              <span className="truncate">
                Opened
                {db.lastOpenedSurface === "site"
                  ? " in site"
                  : db.lastOpenedSurface === "inspector"
                    ? " in inspector"
                    : ""}{" "}
                {openedTime}
              </span>
            </>
          ) : editedTime ? (
            <>
              {editActor?.isAgent ? (
                <Bot className="size-3.5 shrink-0 text-primary/80" />
              ) : (
                <PenLine className="size-3.5 shrink-0 text-muted-foreground/80" />
              )}
              <span className="truncate">
                {db.lastEditSummary
                  ? `${db.lastEditSummary} · ${editedTime}`
                  : `Updated ${editedTime}`}
                {inEditedView && editActor ? ` by ${editActor.label}` : ""}
              </span>
            </>
          ) : openedTime ? (
            <>
              <History className="size-3.5 shrink-0 text-muted-foreground/80" />
              <span className="truncate">Opened {openedTime}</span>
            </>
          ) : (
            <span className="truncate font-mono text-[11px]">{db.id}</span>
          )}
        </div>

        <div className="mt-auto flex items-center justify-between gap-2 border-t border-border/50 pt-3">
          <div className="flex min-w-0 items-center gap-1.5">
            {ownTemplate && inTemplatesView && (
              <Button
                size="sm"
                className="h-8 rounded-lg px-2.5"
                onClick={() => onUseTemplate(`${ownTemplate.orgId}/${ownTemplate.databaseId}`)}
              >
                <CopyPlus className="size-3.5" />
                <span>Use template</span>
              </Button>
            )}
            <Button
              size="sm"
              variant="secondary"
              className="h-8 rounded-lg px-2.5"
              render={<Link to="/databases/$databaseId" params={{ databaseId: db.id }} />}
            >
              <span>Open</span>
              <ArrowRight className="hidden size-3.5 @[240px]:inline" />
            </Button>
            {siteHref && (
              <Button
                size="sm"
                variant="outline"
                className="h-8 rounded-lg px-2.5"
                render={
                  <a
                    href={siteHref}
                    target="_blank"
                    rel="noreferrer"
                    onClick={() => onOpenSite(db)}
                  />
                }
              >
                <span>Live site</span>
                <ExternalLink className="hidden !size-3 opacity-75 @[240px]:inline" />
              </Button>
            )}
          </div>

          {canManage && (
            <div className="flex shrink-0 items-center gap-1.5">
              <ShareDatabasePopover
                databaseId={db.id}
                databaseName={db.name}
                currentUserId={currentUserId}
                isOrgAdmin={isOrgAdmin}
                sessionId={sessionId}
                triggerVariant="outline"
                triggerSize="sm"
                triggerClassName="px-2.5"
              />
            </div>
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
    <div className="flex h-full min-w-0 flex-col gap-2.5 overflow-hidden rounded-xl border border-border/85 bg-card/80 p-4 transition-colors hover:border-primary/40 hover:bg-card">
      <div className="flex min-w-0 items-center gap-2">
        <span className="truncate text-sm font-semibold text-foreground sm:text-base">
          {template.title}
        </span>
        <Badge variant="secondary" className="shrink-0 text-[11px]">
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

      <div className="mt-auto flex items-center justify-between gap-2 border-t border-border/50 pt-3">
        <Button
          size="sm"
          className="h-8 rounded-lg px-2.5"
          onClick={() => onUseTemplate(templateRef)}
        >
          <CopyPlus className="size-3.5" />
          <span>Use template</span>
        </Button>
      </div>
    </div>
  );
}
