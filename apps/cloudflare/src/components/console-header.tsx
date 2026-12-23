import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { BookOpen, Building2, Inbox, Loader2, LogOut, Settings, ShieldAlert } from "lucide-react";
import type { FlamingoImpersonation } from "@/bouncer.ts";
import type { ConsoleDatabaseItem } from "@/server/console-fns.ts";
import { AppearanceToggle } from "@/components/appearance-toggle";
import { CommandPalette } from "@/components/command-palette";
import { Button } from "@/components/ui/button";

interface ConsoleHeaderProps {
  orgName: string;
  orgId?: string;
  active: "databases" | "inbox" | "settings";
  unreadInboxCount?: number;
  impersonating?: FlamingoImpersonation | null;
  databases?: ReadonlyArray<ConsoleDatabaseItem>;
  onCreateDatabase?: () => void;
}

export function ImpersonationBanner({
  impersonating,
  containerClassName = "max-w-5xl",
}: {
  impersonating?: FlamingoImpersonation | null;
  containerClassName?: string;
}) {
  const [exiting, setExiting] = useState(false);
  if (!impersonating) return null;

  return (
    <div className="border-b border-amber-500/40 bg-amber-500/15 text-amber-950 dark:text-amber-100">
      <div
        className={`mx-auto flex ${containerClassName} flex-wrap items-center justify-between gap-2 px-4 py-1.5 text-xs sm:px-5`}
      >
        <div className="flex min-w-0 items-center gap-2">
          <ShieldAlert className="size-3.5 shrink-0 text-amber-700 dark:text-amber-300" />
          <span className="truncate">
            {impersonating.selfOrgView ? (
              <>
                Superadmin view of{" "}
                <strong className="font-semibold text-foreground">
                  {impersonating.orgName ?? impersonating.orgId}
                </strong>
              </>
            ) : (
              <>
                Impersonating{" "}
                <strong className="font-semibold text-foreground">
                  {impersonating.targetName ?? impersonating.targetUserId}
                </strong>{" "}
                ({impersonating.roles.join(", ")}) in{" "}
                <strong className="font-semibold text-foreground">
                  {impersonating.orgName ?? impersonating.orgId}
                </strong>
              </>
            )}
          </span>
        </div>
        <form
          method="post"
          action="/auth/impersonate/stop"
          onSubmit={() => setExiting(true)}
        >
          <input type="hidden" name="return_to" value="/console" />
          <Button
            type="submit"
            size="xs"
            variant="outline"
            disabled={exiting}
            className="border-amber-500/50 bg-amber-500/15 text-amber-950 hover:bg-amber-500/25 dark:border-amber-400/50 dark:bg-amber-500/20 dark:text-amber-50 dark:hover:bg-amber-500/30"
          >
            {exiting ? (
              <Loader2 className="size-3 animate-spin" />
            ) : (
              <LogOut className="size-3" />
            )}
            <span>Stop</span>
          </Button>
        </form>
      </div>
    </div>
  );
}

export function ConsoleHeader({
  orgName,
  orgId,
  active,
  unreadInboxCount = 0,
  impersonating,
  databases,
  onCreateDatabase,
}: ConsoleHeaderProps) {
  return (
    <header className="sticky top-0 z-30 border-b border-border/80 bg-background/85 backdrop-blur-md">
      <ImpersonationBanner impersonating={impersonating} />
      <div className="mx-auto flex h-14 max-w-5xl items-center justify-between gap-3 px-4 sm:px-5">
        <div className="flex min-w-0 items-center gap-2">
          <Link
            to="/console"
            className="flex shrink-0 items-center gap-2 text-base font-bold tracking-tight text-foreground transition-colors hover:text-primary"
          >
            <span className="text-lg" aria-hidden="true">
              🦩
            </span>
            <span>Flamingo</span>
          </Link>
          <span className="text-border" aria-hidden="true">
            /
          </span>
          <Link
            to="/console/settings/$section"
            params={{ section: "general" }}
            title="Organization settings"
            className="inline-flex min-w-0 items-center gap-1.5 rounded-full border border-border/80 bg-card/80 px-2.5 py-1 text-xs font-medium text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground"
          >
            <Building2 className="size-3 shrink-0 text-primary/80" />
            <span className="truncate">{orgName}</span>
          </Link>
        </div>

        <nav className="flex shrink-0 items-center gap-1.5" aria-label="Console navigation">
          <CommandPalette
            orgId={orgId}
            databases={databases}
            onCreateDatabase={onCreateDatabase}
          />
          <Button
            variant={active === "inbox" ? "secondary" : "ghost"}
            size="sm"
            render={<Link to="/console/inbox" />}
            title={unreadInboxCount > 0 ? `Inbox (${unreadInboxCount} unread)` : "Inbox"}
          >
            <Inbox className="size-4 sm:size-3.5" />
            <span className="hidden sm:inline">Inbox</span>
            {unreadInboxCount > 0 && (
              <span className="rounded-full bg-primary px-1.5 py-0.5 font-mono text-[10px] leading-none font-semibold text-primary-foreground">
                {unreadInboxCount > 99 ? "99+" : unreadInboxCount}
              </span>
            )}
          </Button>
          <Button variant="ghost" size="sm" render={<Link to="/docs" />}>
            <BookOpen className="size-4 sm:size-3.5" />
            <span className="hidden sm:inline">Docs</span>
          </Button>
          <Button
            variant={active === "settings" ? "secondary" : "ghost"}
            size="sm"
            render={<Link to="/console/settings" />}
          >
            <Settings className="size-4 sm:size-3.5" />
            <span className="hidden sm:inline">Settings</span>
          </Button>
          <AppearanceToggle />
        </nav>
      </div>
    </header>
  );
}
