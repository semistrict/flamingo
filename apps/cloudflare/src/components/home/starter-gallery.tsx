import { useMemo, useState } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import {
  ArrowLeft,
  ArrowRight,
  BarChart3,
  Bot,
  Check,
  Cloud,
  CopyPlus,
  ExternalLink,
  KeyRound,
  LayoutTemplate,
  Loader2,
  Plus,
  Search,
  Sparkles,
  Users,
} from "lucide-react";
import {
  DatabaseProjectManifestSchema,
  parseJsonc,
  STARTER_CATEGORIES,
  type DatabaseMeta,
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
import { toastManager } from "@/components/ui/toast";

export interface StarterCatalogEntry {
  slug: string;
  title: string;
  summary: string;
  category: StarterCategory;
  order: number;
  highlights: string[];
  requiresConnections: string[];
  hasBindings: boolean;
  hasSite: boolean;
}

const BUILTIN_STARTER_ORG_ID = "flamingo";

const RAW_STARTER_MANIFESTS = import.meta.glob<string>("../../../../../examples/*/flamingo.jsonc", {
  query: "?raw",
  import: "default",
  eager: true,
});

function loadStarterCatalog(): StarterCatalogEntry[] {
  const items: StarterCatalogEntry[] = [];
  for (const [path, raw] of Object.entries(RAW_STARTER_MANIFESTS)) {
    const manifest = DatabaseProjectManifestSchema.parse(parseJsonc(raw, path));
    if (!manifest.starter) continue;
    items.push({
      slug: manifest.starter.slug,
      title: manifest.starter.title,
      summary: manifest.starter.summary,
      category: manifest.starter.category,
      order: manifest.starter.order ?? 100,
      highlights: manifest.starter.highlights ?? [],
      requiresConnections: manifest.starter.requiresConnections ?? [],
      hasBindings: Boolean(manifest.bindings && Object.keys(manifest.bindings).length > 0),
      hasSite: Boolean(manifest.pages),
    });
  }
  items.sort((a, b) => a.order - b.order || a.title.localeCompare(b.title));
  return items;
}

export const STARTER_CATALOG: readonly StarterCatalogEntry[] = loadStarterCatalog();

const CATEGORY_META: Record<
  StarterCategory,
  { label: string; icon: typeof Users; accentClass: string }
> = {
  team: {
    label: "Team",
    icon: Users,
    accentClass: "text-primary",
  },
  ops: {
    label: "Ops",
    icon: Cloud,
    accentClass: "text-sky-600 dark:text-sky-400",
  },
  data: {
    label: "Data",
    icon: BarChart3,
    accentClass: "text-emerald-600 dark:text-emerald-400",
  },
  agents: {
    label: "Agents",
    icon: Bot,
    accentClass: "text-violet-600 dark:text-violet-400",
  },
};

const CONNECTION_LABELS: Record<string, string> = {
  aws: "AWS OIDC (optional)",
  cloudflare: "Cloudflare (optional)",
  "workspace-calendar": "Google Calendar",
};

function connectionLabel(name: string): string {
  return CONNECTION_LABELS[name] ?? `${name} connection`;
}

function formatApiError(data: unknown, status: number): string {
  if (data && typeof data === "object" && "error" in data) {
    const err = (data as { error?: { message?: string; hint?: string } }).error;
    if (err?.message) {
      return err.hint ? `${err.message} (${err.hint})` : err.message;
    }
  }
  return `Request failed (HTTP ${status})`;
}

async function installStarterTemplate(options: {
  templateRef: string;
  orgId: string;
  sessionId?: string | null;
  onInstalled?: (created: DatabaseMeta) => void;
  navigateToInspector: (databaseId: string) => void;
}): Promise<void> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(options.sessionId ? { "X-Flamingo-Session-Id": options.sessionId } : {}),
  };
  const res = await fetch("/api/console/databases", {
    method: "POST",
    headers,
    body: JSON.stringify({ template: options.templateRef }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = formatApiError(data, res.status);
    toastManager.add({ title: "Could not install starter", description: msg, type: "error" });
    return;
  }
  const created = data as DatabaseMeta;
  options.onInstalled?.(created);
  toastManager.add({
    title: `Installed "${created.name}"`,
    description: created.hasSite ? "Opening your live app…" : "Opening Database Inspector…",
    type: "success",
  });
  if (created.hasSite) {
    window.location.assign(
      `/sites/${encodeURIComponent(options.orgId)}/${encodeURIComponent(created.id)}/`,
    );
    return;
  }
  options.navigateToInspector(created.id);
}

export function StarterCard({
  starter,
  installing,
  disabled,
  compact = false,
  onInstall,
}: {
  starter: StarterCatalogEntry;
  installing: boolean;
  disabled: boolean;
  compact?: boolean;
  onInstall: (starter: StarterCatalogEntry) => void;
}) {
  const meta = CATEGORY_META[starter.category];
  const CategoryIcon = meta.icon;

  return (
    <article className="group flex min-w-0 flex-col justify-between gap-4 rounded-xl border border-border/85 bg-card/85 p-4 transition-colors hover:border-primary/45 hover:bg-card sm:p-5">
      <div className="min-w-0 space-y-3">
        <div className="flex items-start justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-border/80 bg-background/80">
              <CategoryIcon className={`size-4 ${meta.accentClass}`} />
            </div>
            <div className="min-w-0">
              <h3 className="truncate text-sm font-semibold text-foreground sm:text-base">
                {starter.title}
              </h3>
              <div className="mt-0.5 flex flex-wrap items-center gap-1.5">
                <Badge variant="secondary" className="px-2 py-0 text-[10px]">
                  {meta.label}
                </Badge>
                {starter.hasBindings && (
                  <Badge variant="outline" className="px-2 py-0 text-[10px]">
                    Binding
                  </Badge>
                )}
              </div>
            </div>
          </div>
        </div>

        <p
          className={`text-xs leading-relaxed text-muted-foreground ${compact ? "line-clamp-2" : "line-clamp-3"}`}
        >
          {starter.summary}
        </p>

        {starter.highlights.length > 0 && (
          <ul className="space-y-1">
            {(compact ? starter.highlights.slice(0, 2) : starter.highlights).map((item) => (
              <li
                key={item}
                className="flex items-center gap-1.5 text-xs text-foreground/85"
              >
                <Check className="size-3 shrink-0 text-primary" />
                <span className="truncate">{item}</span>
              </li>
            ))}
          </ul>
        )}

        {starter.requiresConnections.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
            {starter.requiresConnections.map((conn) => (
              <Badge
                key={conn}
                variant="outline"
                className="border-amber-500/35 bg-amber-500/10 text-[11px] text-amber-800 dark:text-amber-200"
              >
                <KeyRound className="size-3" />
                <span>{connectionLabel(conn)}</span>
              </Badge>
            ))}
          </div>
        )}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-3">
        <Button
          size="sm"
          disabled={disabled}
          onClick={() => onInstall(starter)}
          className="min-w-[132px]"
        >
          {installing ? (
            <>
              <Loader2 className="size-3.5 animate-spin" />
              <span>Installing…</span>
            </>
          ) : (
            <>
              <Sparkles className="size-3.5" />
              <span>Install &amp; Open</span>
            </>
          )}
        </Button>

        <a
          href={`/templates/${encodeURIComponent(starter.slug)}/use`}
          className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground transition-colors hover:text-primary"
        >
          <span>Customize</span>
          <ExternalLink className="size-3" />
        </a>
      </div>
    </article>
  );
}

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

        {/* Organization & deployment-featured templates */}
        {filteredCustomTemplates.length > 0 && (
          <section className="space-y-3 border-t border-border/60 pt-6">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-foreground">
                Organization &amp; Featured Templates
              </h2>
              <span className="text-xs text-muted-foreground">
                {filteredCustomTemplates.length}{" "}
                {filteredCustomTemplates.length === 1 ? "template" : "templates"}
              </span>
            </div>
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {filteredCustomTemplates.map((tmpl) => {
                const ref = `${tmpl.orgId}/${tmpl.databaseId}`;
                const isOwn = tmpl.orgId === overview.orgId;
                const isInstalling = installingRef === ref;
                return (
                  <article
                    key={ref}
                    className="flex min-w-0 flex-col justify-between gap-4 rounded-xl border border-border/85 bg-card/80 p-4 transition-colors hover:border-primary/40 hover:bg-card"
                  >
                    <div className="min-w-0 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="truncate text-sm font-semibold text-foreground">
                          {tmpl.title}
                        </h3>
                        <Badge variant="secondary" className="text-[11px]">
                          <LayoutTemplate className="size-3" />
                          <span>{isOwn ? "Org template" : "Featured"}</span>
                        </Badge>
                      </div>
                      {tmpl.description && (
                        <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">
                          {tmpl.description}
                        </p>
                      )}
                    </div>
                    <div className="flex items-center justify-between gap-2 border-t border-border/60 pt-3">
                      <Button
                        size="sm"
                        disabled={installingRef !== null}
                        onClick={() => void handleInstallRef(ref)}
                      >
                        {isInstalling ? (
                          <>
                            <Loader2 className="size-3.5 animate-spin" />
                            <span>Installing…</span>
                          </>
                        ) : (
                          <>
                            <CopyPlus className="size-3.5" />
                            <span>Install &amp; Open</span>
                          </>
                        )}
                      </Button>
                      {isOwn && (
                        <Link
                          to="/databases/$databaseId"
                          params={{ databaseId: tmpl.databaseId }}
                          className="text-xs font-medium text-muted-foreground hover:text-primary"
                        >
                          Inspect source
                        </Link>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          </section>
        )}
      </main>
    </div>
  );
}
