import { Link } from "@tanstack/react-router";
import { BookOpen, Building2, Settings } from "lucide-react";
import { Button } from "@/components/ui/button";

interface ConsoleHeaderProps {
  orgName: string;
  active: "databases" | "settings";
}

export function ConsoleHeader({ orgName, active }: ConsoleHeaderProps) {
  return (
    <header className="sticky top-0 z-30 border-b border-border/80 bg-background/85 backdrop-blur-md">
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
