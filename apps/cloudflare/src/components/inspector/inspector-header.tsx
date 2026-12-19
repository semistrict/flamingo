import { useState } from "react";
import { Link } from "@tanstack/react-router";
import {
  ArrowLeft,
  Bell,
  BellOff,
  Blocks,
  Copy,
  Database,
  ExternalLink,
  Globe,
  History,
  LayoutTemplate,
  Layers,
  Link2,
  MoreHorizontal,
  Plus,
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
import { ShareDatabasePopover } from "@/components/home/share-database-popover";
import { Button } from "@/components/ui/button";
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "@/components/ui/menu";
import { TabsList, TabsTrigger } from "@/components/ui/tabs";
import { toastManager } from "@/components/ui/toast";
import type { InspectorTab, LiveConnectionStatus } from "./inspector-types";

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
  onRolesChanged,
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
  refreshing?: boolean;
  onRolesChanged: () => void;
  onSlugSaved?: (result: { slug: string; siteUrl: string | null }) => void;
  onRefresh?: () => void;
  onOpenPresence?: () => void;
  onRequestEditSlug: () => void;
  onRequestDeleteDb: () => void;
}) {
  const db = overview.database;
  const canManageDatabase = overview.isOwner || Boolean(overview.isOrgAdmin);
  const [starred, setStarred] = useState(overview.workspace.starred);
  const [togglingStar, setTogglingStar] = useState(false);
  const [muted, setMuted] = useState(overview.workspace.muted);
  const [togglingMute, setTogglingMute] = useState(false);

  async function handleCopy(value: string, label: string) {
    try {
      await navigator.clipboard.writeText(value);
      toastManager.add({ title: `Copied ${label}`, type: "success" });
    } catch {
      toastManager.add({ title: `Could not copy ${label}`, type: "error" });
    }
  }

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

  const isLive = liveStatus === "live";
  const statusLabel = isLive
    ? "Live"
    : liveStatus === "connecting"
      ? "Connecting…"
      : "Reconnecting…";
  const statsSummary = `${overview.totalRecords} ${overview.totalRecords === 1 ? "record" : "records"} · ${overview.collections.length} ${overview.collections.length === 1 ? "collection" : "collections"} · seq #${liveSeq}`;
  const presenceDetails =
    livePresence.length > 0
      ? `\nActive viewers:\n${livePresence
          .map((v) => {
            const route = compactPresenceRoute(v.page);
            const tabs = v.tabs > 1 ? ` · ${v.tabs} tabs` : "";
            return `${v.name} (${route})${tabs}`;
          })
          .join("\n")}`
      : "\n0 active viewers";
  const statusTooltip = `${statsSummary}${presenceDetails}`;
  const statusAriaLabel =
    livePresence.length > 0
      ? `${statusLabel}, ${livePresence.length} online${onOpenPresence ? " — inspect active presence" : ""}`
      : `${statusLabel}${onOpenPresence ? " — inspect active presence" : ""}`;

  const statusPillClass = `inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg border px-2 text-xs font-medium whitespace-nowrap ${
    isLive
      ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:border-emerald-400/25 dark:bg-emerald-500/15 dark:text-emerald-300"
      : "border-amber-500/35 bg-amber-500/10 text-amber-700 dark:border-amber-400/30 dark:bg-amber-500/15 dark:text-amber-300"
  }`;

  const statusPillContent = (
    <>
      <span className="relative flex size-1.5 shrink-0" aria-hidden="true">
        {isLive && livePresence.length > 0 && (
          <span className="absolute inline-flex size-full animate-ping rounded-full bg-emerald-500 opacity-75 motion-reduce:animate-none" />
        )}
        <span
          className={`relative inline-flex size-1.5 rounded-full ${
            isLive ? "bg-emerald-500" : "animate-pulse bg-amber-400"
          }`}
        />
      </span>
      <span>{statusLabel}</span>
      {livePresence.length > 0 && (
        <>
          <span className="opacity-45" aria-hidden="true">
            ·
          </span>
          <span className="tabular-nums">{livePresence.length} online</span>
        </>
      )}
    </>
  );

  return (
    <header className="sticky top-0 z-30 border-b border-border bg-background/90 backdrop-blur-md">
      <ImpersonationBanner impersonating={impersonating} containerClassName="max-w-[1600px]" />
      <div className="mx-auto flex h-14 max-w-[1600px] flex-nowrap items-center justify-between gap-3 px-4 sm:px-5">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            className="h-8 shrink-0 rounded-lg px-2.5"
            render={<Link to="/" />}
          >
            <ArrowLeft className="size-3.5" />
            <span className="sr-only sm:not-sr-only">Console</span>
          </Button>
          <span className="shrink-0 text-muted-foreground/40" aria-hidden="true">
            /
          </span>
          <div className="flex min-w-0 items-center gap-2">
            <span className="shrink-0 text-base leading-none" aria-hidden="true">
              🦩
            </span>
            <h1 className="truncate text-sm font-semibold tracking-tight sm:text-base">
              {db.name}
            </h1>
          </div>
          {onOpenPresence ? (
            <button
              type="button"
              onClick={onOpenPresence}
              title={statusTooltip}
              aria-label={statusAriaLabel}
              className={`${statusPillClass} transition-colors focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none ${
                isLive
                  ? "hover:bg-emerald-500/20 dark:hover:bg-emerald-500/25"
                  : "hover:bg-amber-500/20 dark:hover:bg-amber-500/25"
              }`}
            >
              {statusPillContent}
            </button>
          ) : (
            <span
              role="status"
              title={statusTooltip}
              aria-label={statusAriaLabel}
              className={statusPillClass}
            >
              {statusPillContent}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={togglingStar}
            onClick={() => void handleToggleStar()}
            title={starred ? `Unstar ${db.name}` : `Star ${db.name}`}
            aria-label={starred ? `Unstar ${db.name}` : `Star ${db.name}`}
            aria-pressed={starred}
            className={`h-8 w-8 rounded-lg px-0 ${
              starred
                ? "border-amber-500/40 bg-amber-500/10 text-amber-500 hover:bg-amber-500/15 dark:text-amber-400"
                : "text-muted-foreground hover:text-amber-500 dark:hover:text-amber-300"
            }`}
          >
            <Star className={`size-3.5 ${starred ? "fill-amber-500 dark:fill-amber-400" : ""}`} />
          </Button>

          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={togglingMute}
            onClick={() => void handleToggleMute()}
            title={
              muted ? `Unmute inbox alerts for ${db.name}` : `Mute inbox alerts for ${db.name}`
            }
            aria-label={
              muted ? `Unmute inbox alerts for ${db.name}` : `Mute inbox alerts for ${db.name}`
            }
            aria-pressed={muted}
            className={`hidden h-8 w-8 rounded-lg px-0 sm:inline-flex ${
              muted
                ? "border-amber-500/40 bg-amber-500/10 text-amber-600 hover:bg-amber-500/15 dark:text-amber-300"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            {muted ? <BellOff className="size-3.5" /> : <Bell className="size-3.5" />}
          </Button>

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

          {db.hasSite && (
            <Button
              size="sm"
              className="h-8 rounded-lg px-2.5"
              render={
                <a
                  href={siteUrl}
                  target="_blank"
                  rel="noreferrer"
                  title="Open Site"
                />
              }
            >
              <Globe className="size-3.5" />
              <span className="sr-only sm:not-sr-only">Open Site</span>
              <ExternalLink className="hidden !size-3 opacity-80 sm:inline" />
            </Button>
          )}

          <CommandPalette orgId={db.orgId} compactTrigger />
          <AppearanceToggle variant="outline" />

          <Menu>
            <MenuTrigger
              render={
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  aria-label={`More actions for ${db.name}`}
                  title={`More actions for ${db.name}`}
                  className="h-8 w-8 rounded-lg px-0 text-muted-foreground hover:text-foreground"
                />
              }
            >
              <MoreHorizontal className="size-4" />
            </MenuTrigger>
            <MenuContent align="end" className="min-w-52">
              <MenuItem onClick={() => void handleCopy(db.id, "database ID")}>
                <Copy className="size-3.5" />
                <span>Copy database ID</span>
              </MenuItem>
              {db.hasSite && (
                <MenuItem onClick={() => void handleCopy(siteUrl, "site URL")}>
                  <Globe className="size-3.5" />
                  <span>Copy site URL</span>
                </MenuItem>
              )}
              {canManageDatabase && (
                <MenuItem onClick={onRequestEditSlug}>
                  <Link2 className="size-3.5" />
                  <span>URL slug &amp; redirects…</span>
                </MenuItem>
              )}
              <MenuItem className="sm:hidden" onClick={() => void handleToggleMute()}>
                {muted ? <Bell className="size-3.5" /> : <BellOff className="size-3.5" />}
                <span>{muted ? "Unmute inbox alerts" : "Mute inbox alerts"}</span>
              </MenuItem>
              {canManageDatabase && (
                <>
                  <MenuSeparator />
                  <MenuItem variant="destructive" onClick={onRequestDeleteDb}>
                    <Trash2 className="size-3.5" />
                    <span>Delete database…</span>
                  </MenuItem>
                </>
              )}
            </MenuContent>
          </Menu>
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
    <div className="flex items-center justify-between gap-3">
      <TabsList className="min-w-0 flex-wrap">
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

      <div className="flex shrink-0 items-center gap-2">
        {activeTab === "records" && (
          <Button
            variant="outline"
            size="sm"
            className="h-8 rounded-lg px-2.5"
            onClick={onOpenImport}
          >
            <Upload className="size-3.5" />
            <span>Import CSV</span>
          </Button>
        )}
        <Button size="sm" className="h-8 rounded-lg px-2.5" onClick={onCreateRecord}>
          <Plus className="size-3.5" />
          <span>New Record</span>
        </Button>
      </div>
    </div>
  );
}
