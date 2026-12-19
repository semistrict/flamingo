import { useMemo, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { Search } from "lucide-react";
import {
  STARTER_CATEGORIES,
  type DatabaseMeta,
  type DatabaseTemplateInfo,
  type StarterCategory,
} from "@flamingo/protocol";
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

export interface StarterGalleryProps {
  orgId: string;
  templates: DatabaseTemplateInfo[];
  sessionId?: string | null;
  query?: string;
  onQueryChange?: (next: string) => void;
  onInstalled?: (created: DatabaseMeta) => void;
  onCustomize?: (templateRef: string) => void;
}

/**
 * Inline Base UI Starter Gallery rendered inside the Console Home layout at `/templates`.
 */
export function StarterGallery({
  orgId,
  templates,
  sessionId,
  query: controlledQuery,
  onQueryChange,
  onInstalled,
  onCustomize,
}: StarterGalleryProps) {
  const navigate = useNavigate();
  const [category, setCategory] = useState<"all" | StarterCategory>("all");
  const [uncontrolledQuery, setUncontrolledQuery] = useState(controlledQuery ?? "");
  const [installingRef, setInstallingRef] = useState<string | null>(null);

  const query = onQueryChange ? (controlledQuery ?? "") : uncontrolledQuery;
  function setQuery(next: string) {
    if (onQueryChange) {
      onQueryChange(next);
    } else {
      setUncontrolledQuery(next);
    }
  }

  const orgTemplates = useMemo<DatabaseTemplateInfo[]>(
    () => templates.filter((t) => t.orgId === orgId),
    [templates, orgId],
  );

  const featuredTemplates = useMemo<DatabaseTemplateInfo[]>(
    () => templates.filter((t) => t.orgId !== orgId && t.orgId !== BUILTIN_STARTER_ORG_ID),
    [templates, orgId],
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

  const filterTemplateList = (list: DatabaseTemplateInfo[]) => {
    const q = query.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (t) =>
        t.title.toLowerCase().includes(q) ||
        t.description.toLowerCase().includes(q) ||
        `${t.orgId}/${t.databaseId}`.toLowerCase().includes(q),
    );
  };

  const filteredOrgTemplates = useMemo(
    () => filterTemplateList(orgTemplates),
    [orgTemplates, query],
  );
  const filteredFeaturedTemplates = useMemo(
    () => filterTemplateList(featuredTemplates),
    [featuredTemplates, query],
  );
  const hasMatchingCustomTemplates =
    filteredOrgTemplates.length > 0 || filteredFeaturedTemplates.length > 0;

  async function handleInstallRef(templateRef: string) {
    if (installingRef) return;
    setInstallingRef(templateRef);
    try {
      await installStarterTemplate({
        templateRef,
        orgId,
        sessionId,
        onInstalled,
        navigateToInspector: (databaseId) =>
          void navigate({ to: "/databases/$databaseId", params: { databaseId } }),
      });
    } finally {
      setInstallingRef(null);
    }
  }

  function handleCustomizeStarter(starter: StarterCatalogEntry) {
    if (!onCustomize) return;
    const matched =
      templates.find((t) => t.orgId === BUILTIN_STARTER_ORG_ID && t.databaseId === starter.slug) ??
      templates.find((t) => t.databaseId === starter.slug);
    onCustomize(
      matched ? `${matched.orgId}/${matched.databaseId}` : `${BUILTIN_STARTER_ORG_ID}/${starter.slug}`,
    );
  }

  return (
    <div className="space-y-6">
      {installingRef && (
        <div className="animate-flamingo-progress fixed inset-x-0 top-0 z-50 h-0.5" />
      )}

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
                  <span className="font-mono text-[11px] opacity-75">{countsByCategory[cat]}</span>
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

        <TabsContent value={category} className="mt-4">
          {filteredStarters.length === 0 ? (
            hasMatchingCustomTemplates ? (
              <p className="rounded-xl border border-border/70 bg-card/40 px-4 py-3 text-xs text-muted-foreground">
                No built-in starters match &ldquo;{query}&rdquo;. Showing matching templates below.
              </p>
            ) : (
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
            )
          ) : (
            <div className="grid gap-4 lg:grid-cols-2">
              {filteredStarters.map((starter) => (
                <StarterCard
                  key={starter.slug}
                  starter={starter}
                  installing={installingRef === starter.slug}
                  disabled={installingRef !== null}
                  onInstall={(item) => void handleInstallRef(item.slug)}
                  onCustomize={onCustomize ? handleCustomizeStarter : undefined}
                />
              ))}
            </div>
          )}
        </TabsContent>
      </Tabs>

      <CustomTemplatesSection
        title="Organization templates"
        orgId={orgId}
        templates={filteredOrgTemplates}
        installingRef={installingRef}
        onInstall={(ref) => void handleInstallRef(ref)}
        onCustomize={onCustomize}
      />

      <CustomTemplatesSection
        title="Featured templates"
        orgId={orgId}
        templates={filteredFeaturedTemplates}
        installingRef={installingRef}
        onInstall={(ref) => void handleInstallRef(ref)}
        onCustomize={onCustomize}
      />
    </div>
  );
}
