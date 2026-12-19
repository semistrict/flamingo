import { useMemo, useState } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { ArrowRight, LayoutTemplate, Plus, Sparkles } from "lucide-react";
import type { DatabaseMeta } from "@flamingo/protocol";
import { Button } from "@/components/ui/button";
import {
  STARTER_CATALOG,
  installStarterTemplate,
  type StarterCatalogEntry,
} from "./helpers";
import { StarterCard } from "./starter-card";

/**
 * Curated 4-card Day-1 empty-state showcase embedded inside Console Home so new workspaces
 * immediately present live interactive apps to install in 1 click.
 */
export function StarterEmptyStateStrip({
  orgId,
  sessionId,
  onCreateBlank,
  onInstalled,
}: {
  orgId: string;
  sessionId?: string | null;
  onCreateBlank: () => void;
  onInstalled?: (created: DatabaseMeta) => void;
}) {
  const navigate = useNavigate();
  const [installingSlug, setInstallingSlug] = useState<string | null>(null);
  const featured = useMemo(() => STARTER_CATALOG.slice(0, 4), []);

  async function handleInstall(starter: StarterCatalogEntry) {
    if (installingSlug) return;
    setInstallingSlug(starter.slug);
    try {
      await installStarterTemplate({
        templateRef: starter.slug,
        orgId,
        sessionId,
        onInstalled,
        navigateToInspector: (databaseId) =>
          void navigate({ to: "/databases/$databaseId", params: { databaseId } }),
      });
    } finally {
      setInstallingSlug(null);
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col justify-between gap-4 rounded-2xl border border-border/80 bg-card/60 p-5 sm:flex-row sm:items-center sm:p-6">
        <div className="space-y-1">
          <div className="inline-flex items-center gap-1.5 text-xs font-semibold text-primary">
            <Sparkles className="size-3.5" />
            <span>Ready on Day 1</span>
          </div>
          <h2 className="text-lg font-semibold tracking-tight text-foreground">
            Start from a live interactive example
          </h2>
          <p className="max-w-xl text-sm text-muted-foreground">
            Install any starter in one click to try Flamingo&rsquo;s LiveQueries, stored bindings,
            Security Rules, UI kit, and keyless cloud connections — or start from a blank database.
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" onClick={onCreateBlank}>
            <Plus className="size-3.5" />
            <span>Blank database</span>
          </Button>
          <Button size="sm" variant="secondary" render={<Link to="/templates" />}>
            <LayoutTemplate className="size-3.5" />
            <span>All {STARTER_CATALOG.length} starters</span>
            <ArrowRight className="size-3.5" />
          </Button>
        </div>
      </div>

      <div className="grid gap-4 sm:grid-cols-2">
        {featured.map((starter) => (
          <StarterCard
            key={starter.slug}
            starter={starter}
            compact
            installing={installingSlug === starter.slug}
            disabled={installingSlug !== null}
            onInstall={(item) => void handleInstall(item)}
          />
        ))}
      </div>
    </div>
  );
}
