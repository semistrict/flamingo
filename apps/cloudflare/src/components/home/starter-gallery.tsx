import { useMemo, useState } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { ArrowLeft, ArrowRight, Search, Sparkles } from "lucide-react";
import {
  STARTER_CATEGORIES,
  type DatabaseTemplateInfo,
  type StarterCategory,
} from "@flamingo/protocol";
import type { FlamingoImpersonation } from "@/bouncer.ts";
import type { ConsoleOverview } from "@/server/console-fns.ts";
import { ConsoleHeader } from "@/components/console-header";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { CustomTemplatesSection } from "./starter-gallery/custom-templates-section";
import {
  BUILTIN_STARTER_ORG_ID,
  CATEGORY_META,
  STARTER_CATALOG,
  installStarterTemplate,
  type StarterCatalogEntry,
} from "./starter-gallery/helpers";
import { StarterCard } from "./starter-gallery/starter-card";

export { STARTER_CATALOG, type StarterCatalogEntry };
export { StarterCard } from "./starter-gallery/starter-card";
export { StarterEmptyStateStrip } from "./starter-gallery/empty-state-strip";

/**
 * Full-page Base UI Starter Gallery rendered at `/templates`.
 */
export function StarterGallery({
  overview,
  sessionId,
  impersonating,
  initialQuery = "",
}: {
  overview: ConsoleOverview;
  sessionId?: string | null;
  impersonating?: FlamingoImpersonation | null;
  initialQuery?: string;
}) {
  const navigate = useNavigate();
  const [category, setCategory] = useState<"all" | StarterCategory>("all");
  const [query, setQuery] = useState(initialQuery);
  const [installingRef, setInstallingRef] = useState<string | null>(null);

  const customTemplates = useMemo<DatabaseTemplateInfo[]>(
    () => overview.templates.filter((t) => t.orgId !== BUILTIN_STARTER_ORG_ID),
    [overview.templates],
  );

  const countsByCategory = useMemo(() => {
    const counts: Record<"all" | StarterCategory, number> = {
      all: STARTER_CATALOG.length,
      team: 0,
      ops: 0,
      data: 0,
      agents: 0,
    };
    for (const s of STARTER_CATALOG) {
      counts[s.category]++;
    }
    return counts;
  }, []);

  const filteredStarters = useMemo(() => {
    const q = query.trim().toLowerCase();
    return STARTER_CATALOG.filter((s) => {
      if (category !== "all" && s.category !== category) return false;
      if (!q) return true;
      return (
        s.title.toLowerCase().includes(q) ||
        s.summary.toLowerCase().includes(q) ||
        s.slug.toLowerCase().includes(q) ||
        s.highlights.some((h) => h.toLowerCase().includes(q)) ||
        s.requiresConnections.some((c) => c.toLowerCase().includes(q))
      );
    });
  }, [category, query]);

  const filteredCustomTemplates = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return customTemplates;
    return customTemplates.filter(
      (t) =>
        t.title.toLowerCase().includes(q) ||
        t.description.toLowerCase().includes(q) ||
        `${t.orgId}/${t.databaseId}`.toLowerCase().includes(q),
    );
  }, [customTemplates, query]);

  async function handleInstallRef(templateRef: string) {
    if (installingRef) return;
    setInstallingRef(templateRef);
    try {
      await installStarterTemplate({
        templateRef,
        orgId: overview.orgId,
        sessionId,
        navigateToInspector: (databaseId) =>
          void navigate({ to: "/databases/$databaseId", params: { databaseId } }),
      });
    } finally {
      setInstallingRef(null);
    }
  }

  return (
    <div className="flex min-h-screen flex-col">
      {installingRef && <div className="animate-flamingo-progress fixed inset-x-0 top-0 z-50 h-0.5" />}

      <ConsoleHeader
        orgName={overview.name}
        orgId={overview.orgId}
        active="databases"
        unreadInboxCount={overview.unreadInboxCount}
        impersonating={impersonating}
        databases={overview.databases}
      />

      <main className="mx-auto flex w-full max-w-6xl flex-1 flex-col gap-6 px-4 pt-6 pb-16 sm:px-5 sm:pt-8">
        {/* Top bar */}
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div className="space-y-1.5">
            <Link
              to="/"
              className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
            >
              <ArrowLeft className="size-3.5" />
              <span>Back to workspace</span>
            </Link>
            <div className="flex flex-wrap items-center gap-2.5">
              <h1 className="text-2xl font-semibold tracking-tight text-foreground">
                Starter Gallery
              </h1>
              <Badge variant="default" className="text-xs">
                <Sparkles className="size-3" />
                <span>{STARTER_CATALOG.length} built-in apps</span>
              </Badge>
            </div>
            <p className="max-w-2xl text-sm text-muted-foreground">
              Install any interactive app into{" "}
              <strong className="font-medium text-foreground">{overview.name}</strong> in one
              click. Every starter includes Security Rules, sample data, and a live hosted site.
            </p>
          </div>
          <Button variant="outline" size="sm" render={<Link to="/databases" />}>
            <span>Your databases</span>
            <ArrowRight className="size-3.5" />
          </Button>
        </div>

        {/* Category tabs + search */}
        <Tabs
          value={category}
          onValueChange={(next) => setCategory((next as "all" | StarterCategory) || "all")}
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <TabsList className="overflow-x-auto">
              <TabsTrigger value="all">
                <span>All</span>
                <span className="font-mono text-[11px] opacity-75">{countsByCategory.all}</span>
              </TabsTrigger>
              {STARTER_CATEGORIES.map((cat) => {
                const Icon = CATEGORY_META[cat].icon;
                return (
                  <TabsTrigger key={cat} value={cat}>
                    <Icon className="size-3.5" />
                    <span>{CATEGORY_META[cat].label}</span>
                    <span className="font-mono text-[11px] opacity-75">
                      {countsByCategory[cat]}
                    </span>
                  </TabsTrigger>
                );
              })}
            </TabsList>

            <div className="relative w-full sm:w-64">
              <Search className="pointer-events-none absolute top-2.5 left-3 size-4 text-muted-foreground" />
              <Input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search starters…"
                aria-label="Search starters"
                className="pl-9"
              />
            </div>
          </div>

          <TabsContent value={category} className="mt-2">
            {filteredStarters.length === 0 ? (
              <div className="rounded-xl border border-dashed border-border bg-card/40 px-6 py-12 text-center">
                <p className="text-sm font-medium text-foreground">
                  No starters match &ldquo;{query}&rdquo;.
                </p>
                <Button
                  size="sm"
                  variant="outline"
                  className="mt-3"
                  onClick={() => {
                    setQuery("");
                    setCategory("all");
                  }}
                >
                  Clear filters
                </Button>
              </div>
            ) : (
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                {filteredStarters.map((starter) => (
                  <StarterCard
                    key={starter.slug}
                    starter={starter}
                    installing={installingRef === starter.slug}
                    disabled={installingRef !== null}
                    onInstall={(item) => void handleInstallRef(item.slug)}
                  />
                ))}
              </div>
            )}
          </TabsContent>
        </Tabs>

        <CustomTemplatesSection
          orgId={overview.orgId}
          templates={filteredCustomTemplates}
          installingRef={installingRef}
          onInstall={(ref) => void handleInstallRef(ref)}
        />
      </main>
    </div>
  );
}
