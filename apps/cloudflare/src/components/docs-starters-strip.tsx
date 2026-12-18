import { useMemo, useState } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import {
  ArrowRight,
  BarChart3,
  Bot,
  Check,
  Cloud,
  ExternalLink,
  KeyRound,
  LayoutTemplate,
  Loader2,
  Rocket,
  Sparkles,
  Users,
} from "lucide-react";
import {
  STARTER_CATEGORIES,
  type DatabaseMeta,
  type StarterCategory,
} from "@flamingo/protocol";
import { STARTER_SUMMARIES, type BundledStarterSummary } from "virtual:flamingo-starters-meta";
import { buildLoginReturnUrl } from "@/components/console-ux-helpers";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { toastManager } from "@/components/ui/toast";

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

function formatLaunchError(data: unknown, status: number): string {
  if (data && typeof data === "object" && "error" in data) {
    const err = (data as { error?: { message?: string; hint?: string } }).error;
    if (err?.message) {
      return err.hint ? `${err.message} (${err.hint})` : err.message;
    }
  }
  return `Could not launch starter (HTTP ${status})`;
}

function DocsStarterCard({
  starter,
  launching,
  disabled,
  onLaunch,
}: {
  starter: BundledStarterSummary;
  launching: boolean;
  disabled: boolean;
  onLaunch: (starter: BundledStarterSummary) => void;
}) {
  const meta = CATEGORY_META[starter.category];
  const CategoryIcon = meta.icon;

  return (
    <article className="group flex min-w-0 flex-col justify-between gap-3.5 rounded-xl border border-border/85 bg-card/85 p-4 transition-colors hover:border-primary/45 hover:bg-card">
      <div className="min-w-0 space-y-2.5">
        <div className="flex min-w-0 items-start gap-2.5">
          <div className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/80 bg-background/80">
            <CategoryIcon className={`size-4 ${meta.accentClass}`} />
          </div>
          <div className="min-w-0 flex-1">
            <h3 className="truncate text-sm font-semibold text-foreground">{starter.title}</h3>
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

        <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">
          {starter.summary}
        </p>

        {starter.highlights.length > 0 && (
          <ul className="space-y-1">
            {starter.highlights.slice(0, 2).map((item) => (
              <li key={item} className="flex min-w-0 items-center gap-1.5 text-xs text-foreground/85">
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
                className="border-amber-500/35 bg-amber-500/10 text-[10px] text-amber-800 dark:text-amber-200"
              >
                <KeyRound className="size-2.5" />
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
          onClick={() => onLaunch(starter)}
          className="min-w-[126px]"
        >
          {launching ? (
            <>
              <Loader2 className="size-3.5 animate-spin" />
              <span>Launching…</span>
            </>
          ) : (
            <>
              <Rocket className="size-3.5" />
              <span>Launch starter</span>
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

export function DocsStartersStrip({
  id = "interactive-starters",
  compact = false,
  className = "",
}: {
  id?: string;
  compact?: boolean;
  className?: string;
}) {
  const navigate = useNavigate();
  const [category, setCategory] = useState<"all" | StarterCategory>("all");
  const [expanded, setExpanded] = useState(!compact);
  const [launchingSlug, setLaunchingSlug] = useState<string | null>(null);
  const [launchError, setLaunchError] = useState<string | null>(null);

  const countsByCategory = useMemo(() => {
    const counts: Record<"all" | StarterCategory, number> = {
      all: STARTER_SUMMARIES.length,
      team: 0,
      ops: 0,
      data: 0,
      agents: 0,
    };
    for (const starter of STARTER_SUMMARIES) {
      counts[starter.category]++;
    }
    return counts;
  }, []);

  const visibleStarters = useMemo(() => {
    if (!expanded) return STARTER_SUMMARIES.slice(0, 4);
    if (category === "all") return STARTER_SUMMARIES;
    return STARTER_SUMMARIES.filter((s) => s.category === category);
  }, [category, expanded]);

  async function handleLaunch(starter: BundledStarterSummary) {
    if (launchingSlug) return;
    setLaunchingSlug(starter.slug);
    setLaunchError(null);
    try {
      const res = await fetch("/api/console/databases", {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ template: starter.slug }),
      });

      if (res.status === 401) {
        const returnPath = `/templates/${encodeURIComponent(starter.slug)}/use`;
        window.location.assign(buildLoginReturnUrl(returnPath, ""));
        return;
      }

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const msg = formatLaunchError(data, res.status);
        setLaunchError(msg);
        toastManager.add({ title: "Could not launch starter", description: msg, type: "error" });
        return;
      }

      const created = data as DatabaseMeta;
      toastManager.add({
        title: `Launched "${created.name}"`,
        description: created.hasSite ? "Opening your live app…" : "Opening Database Inspector…",
        type: "success",
      });

      if (created.hasSite) {
        const siteTarget =
          created.siteUrl ??
          `/sites/${encodeURIComponent(created.orgId)}/${encodeURIComponent(created.id)}/`;
        window.location.assign(siteTarget);
        return;
      }

      void navigate({ to: "/databases/$databaseId", params: { databaseId: created.id } });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Network error while launching starter.";
      setLaunchError(msg);
      toastManager.add({ title: "Could not launch starter", description: msg, type: "error" });
    } finally {
      setLaunchingSlug(null);
    }
  }

  return (
    <section id={id} className={`scroll-mt-20 space-y-4 ${className}`}>
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="inline-flex items-center gap-1.5 text-xs font-semibold text-primary">
            <Sparkles className="size-3.5" />
            <span>Interactive Starters</span>
            <Badge variant="secondary" className="px-1.5 py-0 font-mono text-[10px]">
              {STARTER_SUMMARIES.length} live apps
            </Badge>
          </div>
          <h2 className="text-lg font-semibold tracking-tight text-foreground">
            Try a live starter in one click
          </h2>
          <p className="max-w-2xl text-xs leading-relaxed text-muted-foreground sm:text-sm">
            Every starter ships with Security Rules, sample data, and a hosted UI. Launch straight
            into your workspace — or sign in first if you&apos;re browsing as a guest.
          </p>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {compact && !expanded && STARTER_SUMMARIES.length > 4 && (
            <Button size="sm" variant="outline" onClick={() => setExpanded(true)}>
              <LayoutTemplate className="size-3.5" />
              <span>Show all {STARTER_SUMMARIES.length}</span>
            </Button>
          )}
          <Button size="sm" variant="outline" render={<Link to="/templates" />}>
            <span>Starter Gallery</span>
            <ArrowRight className="size-3.5" />
          </Button>
        </div>
      </div>

      {launchError && (
        <div
          role="alert"
          className="rounded-xl border border-destructive/35 bg-destructive/10 px-3.5 py-2.5 text-xs text-foreground"
        >
          {launchError}
        </div>
      )}

      {expanded ? (
        <Tabs
          value={category}
          onValueChange={(next) => setCategory((next as "all" | StarterCategory) || "all")}
        >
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

          <TabsContent value={category} className="mt-3">
            <div className="grid gap-3.5 sm:grid-cols-2">
              {visibleStarters.map((starter) => (
                <DocsStarterCard
                  key={starter.slug}
                  starter={starter}
                  launching={launchingSlug === starter.slug}
                  disabled={launchingSlug !== null}
                  onLaunch={(item) => void handleLaunch(item)}
                />
              ))}
            </div>
          </TabsContent>
        </Tabs>
      ) : (
        <div className="grid gap-3.5 sm:grid-cols-2">
          {visibleStarters.map((starter) => (
            <DocsStarterCard
              key={starter.slug}
              starter={starter}
              launching={launchingSlug === starter.slug}
              disabled={launchingSlug !== null}
              onLaunch={(item) => void handleLaunch(item)}
            />
          ))}
        </div>
      )}
    </section>
  );
}
