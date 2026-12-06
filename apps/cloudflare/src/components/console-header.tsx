import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { BookOpen, Building2, Loader2, LogOut, Settings, ShieldAlert } from "lucide-react";
import type { FlamingoImpersonation } from "@/impersonation.ts";
import { Button } from "@/components/ui/button";
import { toastManager } from "@/components/ui/toast";

interface ConsoleHeaderProps {
  orgName: string;
  active: "databases" | "settings";
  impersonating?: FlamingoImpersonation | null;
}

export function ConsoleHeader({ orgName, active, impersonating }: ConsoleHeaderProps) {
  const [exiting, setExiting] = useState(false);

  async function handleStopImpersonating() {
    if (exiting) return;
    setExiting(true);
    try {
      const res = await fetch("/v1/superadmin/impersonate", { method: "DELETE" });
      if (!res.ok) {
        toastManager.add({
          title: "Failed to exit impersonation",
          description: `HTTP ${res.status}`,
          type: "error",
        });
        setExiting(false);
        return;
      }
      window.location.reload();
    } catch (err) {
      toastManager.add({
        title: "Network error",
        description: err instanceof Error ? err.message : "Failed to exit impersonation",
        type: "error",
      });
      setExiting(false);
    }
  }

  return (
    <header className="sticky top-0 z-30 border-b border-border/80 bg-background/85 backdrop-blur-md">
      {impersonating && (
        <div className="border-b border-amber-500/40 bg-amber-500/15 text-amber-100">
          <div className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-2 px-4 py-1.5 text-xs sm:px-5">
            <div className="flex min-w-0 items-center gap-2">
              <ShieldAlert className="size-3.5 shrink-0 text-amber-300" />
              <span className="truncate">
                {impersonating.targetUserId ? (
                  <>
                    Impersonating{" "}
                    <strong className="font-semibold text-white">
                      {impersonating.targetName ?? impersonating.targetUserId}
                    </strong>{" "}
                    ({impersonating.roles.join(", ")}) in{" "}
                    <strong className="font-semibold text-white">
                      {impersonating.orgName ?? impersonating.orgId}
                    </strong>
                  </>
                ) : (
                  <>
                    Superadmin view of{" "}
                    <strong className="font-semibold text-white">
                      {impersonating.orgName ?? impersonating.orgId}
                    </strong>
                  </>
                )}
              </span>
            </div>
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={exiting}
              onClick={() => void handleStopImpersonating()}
              className="border-amber-400/50 bg-amber-500/20 text-amber-50 hover:bg-amber-500/30"
            >
              {exiting ? (
                <Loader2 className="size-3 animate-spin" />
              ) : (
                <LogOut className="size-3" />
              )}
              <span>Exit</span>
            </Button>
          </div>
        </div>
      )}
      <div className="mx-auto flex h-14 max-w-5xl items-center justify-between gap-3 px-4 sm:px-5">
        <div className="flex min-w-0 items-center gap-2">
          <Link
            to="/"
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
            to="/settings"
            search={{ tab: "organization" }}
            title="Organization settings"
            className="inline-flex min-w-0 items-center gap-1.5 rounded-full border border-border/80 bg-card/80 px-2.5 py-1 text-xs font-medium text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground"
          >
            <Building2 className="size-3 shrink-0 text-primary/80" />
            <span className="truncate">{orgName}</span>
          </Link>
        </div>

        <nav className="flex shrink-0 items-center gap-1.5" aria-label="Console navigation">
          <Button variant="ghost" size="sm" render={<Link to="/docs" />}>
            <BookOpen className="size-4 sm:size-3.5" />
            <span className="hidden sm:inline">Docs</span>
          </Button>
          <Button
            variant={active === "settings" ? "secondary" : "ghost"}
            size="sm"
            render={<Link to="/settings" />}
          >
            <Settings className="size-4 sm:size-3.5" />
            <span className="hidden sm:inline">Settings</span>
          </Button>
        </nav>
      </div>
    </header>
  );
}
