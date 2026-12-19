import { useEffect, useState } from "react";
import { Link } from "@tanstack/react-router";
import {
  ArrowLeft,
  Bell,
  BellOff,
  Blocks,
  Database,
  ExternalLink,
  Globe,
  History,
  LayoutTemplate,
  Layers,
  Link2,
  MoreHorizontal,
  Plus,
  RefreshCw,
  ScrollText,
  ShieldCheck,
  Star,
  Terminal,
  Trash2,
  Upload,
} from "lucide-react";
import type { PresenceViewer } from "@flamingo/protocol";
import type { FlamingoImpersonation } from "@/bouncer.ts";
import type { InspectorOverviewDto } from "@/server/inspector-fns.ts";
import { AppearanceToggle } from "@/components/appearance-toggle";
import { CommandPalette } from "@/components/command-palette";
import { ImpersonationBanner } from "@/components/console-header";
import { CopyableId } from "@/components/copyable-id";
import { ShareDatabasePopover } from "@/components/home/share-database-popover";
import { Button } from "@/components/ui/button";
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "@/components/ui/menu";
import { TabsList, TabsTrigger } from "@/components/ui/tabs";
import { toastManager } from "@/components/ui/toast";
import type { InspectorTab, LiveConnectionStatus } from "./inspector-types";
import { SlugRedirectsPopover } from "./slug-redirects-popover";

function compactPresenceRoute(page: string): string {
  if (!page) return "/";
  try {
    return new URL(page).pathname || "/";
  } catch {
    return page;
  }
}

export function InspectorHeader({
  overview,
  impersonating,
  siteUrl,
  liveStatus,
  liveSeq,
  livePresence,
  refreshing,
  onRolesChanged,
  onSlugSaved,
  onRefresh,
  onOpenPresence,
  onRequestEditSlug,
  onRequestDeleteDb,
}: {
  overview: InspectorOverviewDto;
  impersonating?: FlamingoImpersonation | null;
  siteUrl: string;
  liveStatus: LiveConnectionStatus;
  liveSeq: number;
  livePresence: PresenceViewer[];
  refreshing: boolean;
  onRolesChanged: () => void;
  onSlugSaved?: (result: { slug: string; siteUrl: string | null }) => void;
  onRefresh: () => void;
  onOpenPresence?: () => void;
  onRequestEditSlug: () => void;
  onRequestDeleteDb: () => void;
}) {
  const db = overview.database;
  const canManageDatabase = overview.isOwner || Boolean(overview.isOrgAdmin);
  const [activeSlug, setActiveSlug] = useState<string | null>(db.slug ?? null);
  const [activeSiteUrl, setActiveSiteUrl] = useState<string>(siteUrl);
  const [starred, setStarred] = useState(overview.workspace.starred);
  const [togglingStar, setTogglingStar] = useState(false);
  const [muted, setMuted] = useState(overview.workspace.muted);
  const [togglingMute, setTogglingMute] = useState(false);

  useEffect(() => {
    setActiveSlug(db.slug ?? null);
  }, [db.slug]);

  useEffect(() => {
    setActiveSiteUrl(siteUrl);
  }, [siteUrl]);

  async function handleToggleStar() {
    if (togglingStar) return;
    const next = !starred;
    setTogglingStar(true);
    setStarred(next);
    try {
      const res = await fetch(`/api/console/databases/${encodeURIComponent(db.id)}/star`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ starred: next }),
      });
      if (!res.ok) {
        setStarred(!next);
        toastManager.add({ title: "Could not update star", type: "error" });
      }
    } catch {
      setStarred(!next);
      toastManager.add({ title: "Network error", type: "error" });
    } finally {
      setTogglingStar(false);
    }
  }

  async function handleToggleMute() {
    if (togglingMute) return;
    const next = !muted;
    setTogglingMute(true);
    setMuted(next);
    try {
      const res = await fetch(`/api/console/databases/${encodeURIComponent(db.id)}/mute`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ muted: next }),
      });
      if (!res.ok) {
        setMuted(!next);
        toastManager.add({ title: "Could not update inbox alert preference", type: "error" });
        return;
      }
      toastManager.add({
        title: next
          ? `Muted inbox alerts for "${db.name}"`
          : `Unmuted inbox alerts for "${db.name}"`,
        type: "success",
      });
    } catch {
      setMuted(!next);
      toastManager.add({ title: "Network error", type: "error" });
    } finally {
      setTogglingMute(false);
    }
  }

  return (
    <header className="sticky top-0 z-30 border-b border-border bg-background/90 backdrop-blur-md">
      <ImpersonationBanner impersonating={impersonating} containerClassName="max-w-[1600px]" />
      <div className="mx-auto flex max-w-[1600px] flex-wrap items-center justify-between gap-2.5 px-4 py-3 sm:gap-3 sm:px-5">
        <div className="flex min-w-0 flex-wrap items-center gap-2 sm:gap-2.5">
          <Button variant="outline" size="sm" render={<Link to="/" />}>
            <ArrowLeft className="size-3.5" />
            <span>Console</span>
          </Button>
          <span className="text-muted-foreground/40">/</span>
          <div className="flex min-w-0 items-center gap-2">
            <span className="text-lg" aria-hidden="true">
              🦩
            </span>
            <h1 className="truncate text-base font-bold tracking-tight">{db.name}</h1>
            <button
              type="button"
              disabled={togglingStar}
              onClick={() => void handleToggleStar()}
              title={starred ? `Unstar ${db.name}` : `Star ${db.name}`}
              aria-label={starred ? `Unstar ${db.name}` : `Star ${db.name}`}
              aria-pressed={starred}
              className={`inline-flex size-7 items-center justify-center rounded-md transition-colors hover:bg-accent ${
                starred
                  ? "text-amber-500 dark:text-amber-400"
                  : "text-muted-foreground hover:text-amber-500 dark:hover:text-amber-300"
              }`}
            >
              <Star className={`size-4 ${starred ? "fill-amber-500 dark:fill-amber-400" : ""}`} />
            </button>
            <button
              type="button"
              disabled={togglingMute}
              onClick={() => void handleToggleMute()}
              title={
                muted ? `Unmute inbox alerts for ${db.name}` : `Mute inbox alerts for ${db.name}`
              }
              aria-label={
                muted ? `Unmute inbox alerts for ${db.name}` : `Mute inbox alerts for ${db.name}`
              }
              aria-pressed={muted}
              className={`inline-flex size-7 items-center justify-center rounded-md transition-colors hover:bg-accent ${
                muted
                  ? "text-amber-600 dark:text-amber-300"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              {muted ? <BellOff className="size-3.5" /> : <Bell className="size-3.5" />}
            </button>
            <CopyableId
              value={db.id}
              label="database ID"
              variant="pill"
              className="max-w-[190px] sm:max-w-none"
            />
            {canManageDatabase
              ? (activeSlug || db.hasSite) && (
                  <SlugRedirectsPopover
                    databaseId={db.id}
                    databaseName={db.name}
                    orgId={db.orgId}
                    orgSlug={overview.orgSlug}
                    siteSubdomainBase={overview.siteSubdomainBase}
                    origin={overview.origin}
                    currentSlug={activeSlug}
                    fallbackUrl={activeSiteUrl}
                    sessionId={overview.sessionId}
                    onSlugSaved={(updated) => {
                      setActiveSlug(updated.slug);
                      if (updated.siteUrl) setActiveSiteUrl(updated.siteUrl);
                      if (onSlugSaved) onSlugSaved(updated);
                      else onRolesChanged();
                    }}
                  />
                )
              : db.hasSite && (
                  <CopyableId
                    value={activeSiteUrl}
                    label="site URL"
                    variant="pill"
                    className="hidden max-w-[220px] sm:inline-flex md:max-w-[300px]"
                  />
                )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="hidden items-center gap-1.5 rounded-lg border border-border/80 bg-card/70 px-2.5 py-1 text-xs text-muted-foreground lg:flex">
            <span
              className={`inline-flex items-center gap-1 font-medium ${
                liveStatus === "live"
                  ? "text-emerald-700 dark:text-emerald-300"
                  : "text-amber-700 dark:text-amber-300"
              }`}
            >
              <span
                className={`size-1.5 rounded-full ${
                  liveStatus === "live" ? "bg-emerald-400" : "animate-pulse bg-amber-400"
                }`}
              />
              {liveStatus === "live"
                ? "Live"
                : liveStatus === "connecting"
                  ? "Connecting…"
                  : "Reconnecting…"}
            </span>
            <span className="text-border">·</span>
            <span>
              <strong className="text-foreground">{overview.totalRecords}</strong> records
            </span>
            <span className="text-border">·</span>
            <span>
              <strong className="text-foreground">{overview.collections.length}</strong> collections
            </span>
            <span className="text-border">·</span>
            <span className="font-mono">seq #{liveSeq}</span>
            {livePresence.length === 0 && (
              <>
                <span className="text-border">·</span>
                <span>
                  <strong className="text-foreground">0</strong> online
                </span>
              </>
            )}
          </div>

          {livePresence.length > 0 && (() => {
            const presenceTitle = `Active viewers:\n${livePresence
              .map((v) => {
                const route = compactPresenceRoute(v.page);
                const tabs = v.tabs > 1 ? ` · ${v.tabs} tabs` : "";
                return `${v.name} (${route})${tabs}`;
              })
              .join("\n")}`;
            const viewerLabel = `${livePresence.length} live ${livePresence.length === 1 ? "viewer" : "viewers"}`;
            const presenceContent = (
              <>
                <span className="relative flex size-2" aria-hidden="true">
                  <span className="absolute inline-flex size-full animate-ping rounded-full bg-emerald-500 opacity-75 motion-reduce:animate-none" />
                  <span className="relative inline-flex size-2 rounded-full bg-emerald-500" />
                </span>
                <span className="tabular-nums">{livePresence.length} live</span>
              </>
            );
            const baseClass =
              "inline-flex h-8 items-center gap-1.5 rounded-full border border-emerald-500/35 bg-emerald-500/10 px-2.5 text-xs font-medium text-emerald-700 dark:border-emerald-400/30 dark:bg-emerald-500/15 dark:text-emerald-300";
            return onOpenPresence ? (
              <button
                type="button"
                onClick={onOpenPresence}
                title={presenceTitle}
                aria-label={`${viewerLabel} — inspect active presence`}
                className={`${baseClass} transition-colors hover:bg-emerald-500/20 focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none dark:hover:bg-emerald-500/25`}
              >
                {presenceContent}
              </button>
            ) : (
              <span
                role="status"
                title={presenceTitle}
                aria-label={viewerLabel}
                className={baseClass}
              >
                {presenceContent}
              </span>
            );
          })()}

          {overview.isOwner && (
            <ShareDatabasePopover
              databaseId={db.id}
              databaseName={db.name}
              currentUserId={overview.currentUserId}
              isOrgAdmin={overview.isOrgAdmin}
              sessionId={overview.sessionId}
              triggerVariant="outline"
              triggerSize="sm"
              onRolesChanged={onRolesChanged}
            />
          )}

          <Button variant="outline" size="sm" disabled={refreshing} onClick={onRefresh}>
            <RefreshCw className={`size-3.5 ${refreshing ? "animate-spin" : ""}`} />
            <span>Refresh</span>
          </Button>
          {db.hasSite && (
            <Button
              size="sm"
              render={
                <a
                  href={activeSiteUrl}
                  target="_blank"
                  rel="noreferrer"
                />
              }
            >
              <Globe className="size-3.5" />
              <span>Open Site</span>
              <ExternalLink className="size-3" />
            </Button>
          )}
          {canManageDatabase && (
            <Menu>
              <MenuTrigger
                render={
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    aria-label={`More actions for ${db.name}`}
                    title={`More actions for ${db.name}`}
                    className="px-2"
                  />
                }
              >
                <MoreHorizontal className="size-4" />
              </MenuTrigger>
              <MenuContent align="end">
                <MenuItem onClick={onRequestEditSlug}>
                  <Link2 className="size-3.5" />
                  <span>Edit URL slug…</span>
                </MenuItem>
                <MenuSeparator />
                <MenuItem variant="destructive" onClick={onRequestDeleteDb}>
                  <Trash2 className="size-3.5" />
                  <span>Delete database…</span>
                </MenuItem>
              </MenuContent>
            </Menu>
          )}
          <CommandPalette orgId={db.orgId} compactTrigger />
          <AppearanceToggle />
        </div>
      </div>
    </header>
  );
}

export function InspectorTabBar({
  isOwner,
  activeTab,
  checkpointsCount,
  onOpenImport,
  onCreateRecord,
}: {
  isOwner: boolean;
  activeTab: InspectorTab;
  checkpointsCount: number;
  onOpenImport: () => void;
  onCreateRecord: () => void;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <TabsList className="flex-wrap">
        <TabsTrigger value="records">
          <Database className="size-3.5" />
          Records
        </TabsTrigger>
        {isOwner && (
          <>
            <TabsTrigger value="rules">
              <ShieldCheck className="size-3.5" />
              Security Rules
            </TabsTrigger>
            <TabsTrigger value="bindings">
              <Blocks className="size-3.5" />
              Bindings
            </TabsTrigger>
            <TabsTrigger value="checkpoints">
              <History className="size-3.5" />
              Checkpoints ({checkpointsCount})
            </TabsTrigger>
            <TabsTrigger value="internals">
              <Layers className="size-3.5" />
              Assets, Roles &amp; Indexes
            </TabsTrigger>
            <TabsTrigger value="template">
              <LayoutTemplate className="size-3.5" />
              Template
            </TabsTrigger>
            <TabsTrigger value="logs">
              <Terminal className="size-3.5" />
              Logs
            </TabsTrigger>
          </>
        )}
        <TabsTrigger value="audit">
          <ScrollText className="size-3.5" />
          Audit Log
        </TabsTrigger>
      </TabsList>

      <div className="flex items-center gap-2">
        {activeTab === "records" && (
          <Button variant="outline" size="sm" onClick={onOpenImport}>
            <Upload /> Import CSV
          </Button>
        )}
        <Button size="sm" onClick={onCreateRecord}>
          <Plus className="size-3.5" />
          <span>New Record</span>
        </Button>
      </div>
    </div>
  );
}
