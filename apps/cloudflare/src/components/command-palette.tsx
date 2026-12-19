import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import {
  Blocks,
  BookOpen,
  Bot,
  Building2,
  Clock,
  CornerDownLeft,
  Database,
  ExternalLink,
  Globe,
  History,
  Home,
  Inbox,
  KeyRound,
  Loader2,
  Monitor,
  Moon,
  Palette,
  PenLine,
  Plug,
  Plus,
  Puzzle,
  Search,
  ShieldCheck,
  Star,
  Sun,
  Terminal,
} from "lucide-react";
import type { ThemeAppearance } from "@flamingo/protocol";
import {
  getHomeState,
  type ConsoleDatabaseItem,
} from "@/server/console-fns.ts";
import { setAppearancePreference, useAppearance } from "@/components/appearance-toggle";
import { databaseSitePath } from "@/components/home/home-helpers.ts";
import { cn } from "@/lib/utils";

export const PENDING_CONSOLE_ACTION_KEY = "flamingo:pending-console-action";

export interface CommandPaletteProps {
  orgId?: string;
  currentDatabaseId?: string;
  databases?: ReadonlyArray<ConsoleDatabaseItem>;
  onCreateDatabase?: () => void;
  /** Optional external trigger button renderer or trigger className. */
  triggerClassName?: string;
  /** Compact mode for narrower headers (e.g. Inspector). */
  compactTrigger?: boolean;
}

type CommandGroup = "Current Database" | "Databases" | "Views" | "Settings" | "Actions";

interface PaletteItem {
  id: string;
  group: CommandGroup;
  label: string;
  subtitle?: string;
  keywords: string;
  icon: typeof Database;
  starred?: boolean;
  hasSite?: boolean;
  active?: boolean;
  onSelect: (opts: { shiftKey: boolean }) => void;
}

/** Lightweight fuzzy scorer: exact/prefix > word boundary > substring > ordered subsequence. */
function fuzzyScore(query: string, target: string): number {
  const q = query.trim().toLowerCase();
  if (!q) return 1;
  const t = target.toLowerCase();
  if (t === q) return 120;
  if (t.startsWith(q)) return 100;
  const subIdx = t.indexOf(q);
  if (subIdx >= 0) {
    const prev = t[subIdx - 1];
    const atBoundary = prev === " " || prev === "-" || prev === "_" || prev === "/";
    return (atBoundary ? 85 : 70) - Math.min(subIdx, 25) * 0.5;
  }
  let qi = 0;
  let streak = 0;
  let score = 0;
  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] === q[qi]) {
      qi++;
      streak++;
      score += 4 + streak * 2;
    } else {
      streak = 0;
    }
  }
  return qi === q.length ? score : 0;
}

const GROUP_ORDER: ReadonlyArray<CommandGroup> = [
  "Current Database",
  "Databases",
  "Views",
  "Settings",
  "Actions",
];

const CURRENT_DB_JUMPS: ReadonlyArray<{
  tab: "pages" | "records" | "rules" | "bindings" | "checkpoints" | "logs";
  label: string;
  subtitle: string;
  keywords: string;
  icon: typeof Database;
}> = [
  {
    tab: "pages",
    label: "Pages",
    subtitle: "Hosted pages and live site files",
    keywords: "pages site html live hosted web",
    icon: Globe,
  },
  {
    tab: "records",
    label: "Records",
    subtitle: "Browse and edit collections and documents",
    keywords: "records data collections documents table rows",
    icon: Database,
  },
  {
    tab: "rules",
    label: "Rules",
    subtitle: "Security Rules editor and permissions",
    keywords: "rules security permissions auth policies",
    icon: ShieldCheck,
  },
  {
    tab: "bindings",
    label: "Bindings & Code Runner",
    subtitle: "Stored bindings and sandboxed code runner",
    keywords: "bindings code runner execute scripts modules",
    icon: Blocks,
  },
  {
    tab: "checkpoints",
    label: "Checkpoints",
    subtitle: "Snapshots and point-in-time rollback",
    keywords: "checkpoints snapshots backups restore rollback pitr",
    icon: History,
  },
  {
    tab: "logs",
    label: "Logs",
    subtitle: "Page console output and failed requests",
    keywords: "logs console errors debug requests output",
    icon: Terminal,
  },
];

export function CommandPalette({
  orgId,
  currentDatabaseId,
  databases,
  onCreateDatabase,
  triggerClassName,
  compactTrigger = false,
}: CommandPaletteProps) {
  const navigate = useNavigate();
  const location = useLocation();
  const { appearance } = useAppearance();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [fetchedOrgId, setFetchedOrgId] = useState<string | undefined>(orgId);
  const [fetchedDatabases, setFetchedDatabases] = useState<ConsoleDatabaseItem[] | null>(null);
  const [loadingDatabases, setLoadingDatabases] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const mountedRef = useRef(true);
  const fetchInFlightRef = useRef(false);

  const effectiveOrgId = orgId ?? fetchedOrgId;
  const effectiveDatabases = databases ?? fetchedDatabases ?? [];

  const routeContext = useMemo(() => {
    const match = /^\/databases\/([^/]+)(?:\/([^/]+))?\/?$/.exec(location.pathname);
    let routeDbId: string | undefined;
    if (match?.[1]) {
      try {
        routeDbId = decodeURIComponent(match[1]);
      } catch {
        routeDbId = match[1];
      }
    }
    const databaseId = currentDatabaseId ?? routeDbId;
    const activeTab =
      routeDbId && databaseId === routeDbId ? (match?.[2] || "records") : undefined;
    return { databaseId, activeTab };
  }, [currentDatabaseId, location.pathname]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Global ⌘K / Ctrl+K shortcut.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k" && !event.altKey) {
        event.preventDefault();
        setOpen((prev) => !prev);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // Reset search & focus input only when the palette opens.
  useEffect(() => {
    if (!open) return;
    setQuery("");
    setActiveIndex(0);
    const frame = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [open]);

  // Lazily load org databases on first open when not supplied via props,
  // independent of the search input so typing while loading is never cleared.
  useEffect(() => {
    if (!open || databases !== undefined || fetchedDatabases !== null || fetchInFlightRef.current) {
      return;
    }
    fetchInFlightRef.current = true;
    setLoadingDatabases(true);
    void getHomeState()
      .then((res) => {
        if (!mountedRef.current) return;
        if (res.overview) {
          setFetchedOrgId(res.overview.orgId);
          setFetchedDatabases(res.overview.databases);
        } else {
          setFetchedDatabases([]);
        }
      })
      .catch(() => {
        if (mountedRef.current) setFetchedDatabases([]);
      })
      .finally(() => {
        fetchInFlightRef.current = false;
        if (mountedRef.current) setLoadingDatabases(false);
      });
  }, [open, databases, fetchedDatabases]);

  const closeAndRun = useCallback((fn: () => void) => {
    setOpen(false);
    fn();
  }, []);

  const allItems = useMemo<PaletteItem[]>(() => {
    const activeDb = routeContext.databaseId
      ? effectiveDatabases.find((db) => db.id === routeContext.databaseId)
      : undefined;
    const currentDbItems: PaletteItem[] = routeContext.databaseId
      ? CURRENT_DB_JUMPS.map((jump) => {
          const targetDbId = routeContext.databaseId!;
          const dbHint = activeDb
            ? `${activeDb.name}${activeDb.slug?.trim() ? ` /${activeDb.slug.trim()}` : ""}`
            : targetDbId;
          return {
            id: `current-db:${jump.tab}`,
            group: "Current Database",
            label: jump.label,
            subtitle: jump.subtitle,
            keywords: `current database inspector ${jump.tab} ${jump.label} ${jump.keywords} ${dbHint}`,
            icon: jump.icon,
            active: routeContext.activeTab === jump.tab,
            onSelect: () => {
              void navigate({
                to: "/databases/$databaseId/$tab",
                params: { databaseId: targetDbId, tab: jump.tab },
              });
            },
          };
        })
      : [];

    const sortedDbs = [...effectiveDatabases].sort((a, b) => {
      if (a.starred !== b.starred) return a.starred ? -1 : 1;
      const aTs = a.lastOpenedAt ?? a.updatedAt ?? a.createdAt;
      const bTs = b.lastOpenedAt ?? b.updatedAt ?? b.createdAt;
      return bTs.localeCompare(aTs);
    });

    const dbItems: PaletteItem[] = sortedDbs.map((db) => {
      const slug = db.slug?.trim();
      const subtitle = [slug ? `/${slug}` : null, db.id, db.hasSite ? "Live site" : null]
        .filter(Boolean)
        .join(" · ");
      return {
        id: `db:${db.id}`,
        group: "Databases",
        label: db.name,
        subtitle,
        keywords: `${db.name} ${slug ? `${slug} /${slug} ` : ""}${db.id} database ${db.starred ? "starred favorite" : ""} ${db.hasSite ? "site live page" : ""}`,
        icon: db.hasSite ? Globe : Database,
        starred: db.starred,
        hasSite: db.hasSite,
        onSelect: ({ shiftKey }) => {
          if (shiftKey && db.hasSite && (db.siteUrl?.trim() || effectiveOrgId)) {
            window.open(
              databaseSitePath(effectiveOrgId ?? "", db.id, db.siteRoute, db.siteUrl),
              "_blank",
              "noopener,noreferrer",
            );
            return;
          }
          void navigate({ to: "/databases/$databaseId", params: { databaseId: db.id } });
        },
      };
    });

    const viewItems: PaletteItem[] = [
      {
        id: "view:home",
        group: "Views",
        label: "Home",
        subtitle: "Workspace overview and live sites",
        keywords: "home sites workspace databases overview",
        icon: Home,
        onSelect: () => void navigate({ to: "/" }),
      },
      {
        id: "view:databases",
        group: "Views",
        label: "All Databases",
        subtitle: "Browse every database in this organization",
        keywords: "all databases list workspace",
        icon: Database,
        onSelect: () => void navigate({ to: "/databases" }),
      },
      {
        id: "view:starred",
        group: "Views",
        label: "Starred",
        subtitle: "Your pinned databases",
        keywords: "starred favorites pinned",
        icon: Star,
        onSelect: () => void navigate({ to: "/starred" }),
      },
      {
        id: "view:opened",
        group: "Views",
        label: "Recently Opened",
        subtitle: "Databases you visited recently",
        keywords: "recently opened history visited",
        icon: Clock,
        onSelect: () => void navigate({ to: "/opened" }),
      },
      {
        id: "view:recent",
        group: "Views",
        label: "New (24h)",
        subtitle: "Databases created in the last 24 hours",
        keywords: "recent new 24h created",
        icon: Clock,
        onSelect: () => void navigate({ to: "/recent" }),
      },
      {
        id: "view:edited",
        group: "Views",
        label: "Recently Edited",
        subtitle: "Databases you modified recently",
        keywords: "recently edited modified changes",
        icon: PenLine,
        onSelect: () => void navigate({ to: "/edited" }),
      },
      {
        id: "view:inbox",
        group: "Views",
        label: "Inbox",
        subtitle: "Activity updates and notifications",
        keywords: "inbox notifications activity unread",
        icon: Inbox,
        onSelect: () => void navigate({ to: "/inbox" }),
      },
      {
        id: "view:docs",
        group: "Views",
        label: "Docs",
        subtitle: "Guides, SDK, Security Rules, and API reference",
        keywords: "docs documentation guides help reference",
        icon: BookOpen,
        onSelect: () => void navigate({ to: "/docs" }),
      },
    ];

    const settingsItems: PaletteItem[] = [
      {
        id: "settings:general",
        group: "Settings",
        label: "Settings — General",
        subtitle: "Organization profile, members, and invitations",
        keywords: "settings general organization members org",
        icon: Building2,
        onSelect: () => void navigate({ to: "/settings/$section", params: { section: "general" } }),
      },
      {
        id: "settings:appearance",
        group: "Settings",
        label: "Settings — Appearance",
        subtitle: "Hosted page theme, colors, fonts, and guidelines",
        keywords: "settings appearance theme styling colors fonts",
        icon: Palette,
        onSelect: () => void navigate({ to: "/settings/$section", params: { section: "appearance" } }),
      },
      {
        id: "settings:connections",
        group: "Settings",
        label: "Settings — Connections",
        subtitle: "External API connections and OAuth accounts",
        keywords: "settings connections oauth apis external",
        icon: Plug,
        onSelect: () => void navigate({ to: "/settings/$section", params: { section: "connections" } }),
      },
      {
        id: "settings:extensions",
        group: "Settings",
        label: "Settings — Extensions",
        subtitle: "Organization-wide hosted site extensions",
        keywords: "settings extensions plugins widgets",
        icon: Puzzle,
        onSelect: () => void navigate({ to: "/settings/$section", params: { section: "extensions" } }),
      },
      {
        id: "settings:agents",
        group: "Settings",
        label: "Settings — Agents",
        subtitle: "Manage AI agent clients and access tokens",
        keywords: "settings agents mcp oauth clients",
        icon: Bot,
        onSelect: () => void navigate({ to: "/settings/$section", params: { section: "agents" } }),
      },
      {
        id: "settings:keys",
        group: "Settings",
        label: "Settings — API Keys",
        subtitle: "Personal and service API keys",
        keywords: "settings api keys tokens credentials",
        icon: KeyRound,
        onSelect: () => void navigate({ to: "/settings/$section", params: { section: "keys" } }),
      },
    ];

    const appearanceActions: Array<{ value: ThemeAppearance; label: string; icon: typeof Sun }> = [
      { value: "light", label: "Switch Appearance: Light", icon: Sun },
      { value: "dark", label: "Switch Appearance: Dark", icon: Moon },
      { value: "system", label: "Switch Appearance: System", icon: Monitor },
    ];

    const actionItems: PaletteItem[] = [
      {
        id: "action:create-db",
        group: "Actions",
        label: "Create New Database",
        subtitle: "Provision a fresh database in this organization",
        keywords: "create new database add provision",
        icon: Plus,
        onSelect: () => {
          if (onCreateDatabase) {
            onCreateDatabase();
            return;
          }
          try {
            window.sessionStorage.setItem(PENDING_CONSOLE_ACTION_KEY, "create-database");
          } catch {
            // Ignore storage errors.
          }
          void navigate({ to: "/" });
        },
      },
      ...appearanceActions.map((mode) => ({
        id: `action:appearance:${mode.value}`,
        group: "Actions" as const,
        label: mode.label,
        subtitle: appearance === mode.value ? "Currently active" : "Syncs across Console and Hosted Sites",
        keywords: `appearance theme color mode ${mode.value} light dark system`,
        icon: mode.icon,
        active: appearance === mode.value,
        onSelect: () => setAppearancePreference(mode.value),
      })),
    ];

    return [...currentDbItems, ...dbItems, ...viewItems, ...settingsItems, ...actionItems];
  }, [appearance, effectiveDatabases, effectiveOrgId, navigate, onCreateDatabase, routeContext]);

  const filteredItems = useMemo(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      // Show up to 6 top databases first when query is empty, plus all views/settings/actions.
      const topDbs = allItems.filter((item) => item.group === "Databases").slice(0, 6);
      const rest = allItems.filter((item) => item.group !== "Databases");
      return [...topDbs, ...rest];
    }
    return allItems
      .map((item) => ({
        item,
        score: Math.max(
          fuzzyScore(trimmed, item.label) * 1.2,
          fuzzyScore(trimmed, item.keywords),
        ),
      }))
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score)
      .map((entry) => entry.item);
  }, [allItems, query]);

  const grouped = useMemo(() => {
    const map = new Map<CommandGroup, Array<{ item: PaletteItem; flatIndex: number }>>();
    for (const group of GROUP_ORDER) map.set(group, []);
    let flatIndex = 0;
    const ordered: PaletteItem[] = [];
    for (const group of GROUP_ORDER) {
      for (const item of filteredItems) {
        if (item.group === group) {
          map.get(group)!.push({ item, flatIndex });
          ordered.push(item);
          flatIndex++;
        }
      }
    }
    return {
      sections: GROUP_ORDER.map((group) => ({ group, entries: map.get(group)! })).filter(
        (s) => s.entries.length > 0,
      ),
      ordered,
    };
  }, [filteredItems]);

  // Clamp activeIndex whenever results shrink.
  useEffect(() => {
    setActiveIndex((prev) =>
      grouped.ordered.length === 0 ? 0 : Math.min(prev, grouped.ordered.length - 1),
    );
  }, [grouped.ordered.length]);

  // Keep active row scrolled into view.
  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>(`[data-palette-idx="${activeIndex}"]`);
    el?.scrollIntoView({ block: "nearest" });
  }, [activeIndex]);

  const activeItem = grouped.ordered[activeIndex];

  return (
    <DialogPrimitive.Root open={open} onOpenChange={setOpen}>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label="Quick switcher (Command K)"
        title="Quick switcher (⌘K)"
        className={cn(
          "inline-flex h-8 items-center gap-2 rounded-lg border border-border/80 bg-card/80 text-xs text-muted-foreground shadow-2xs transition-colors hover:border-primary/40 hover:bg-accent/70 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none",
          compactTrigger ? "px-2" : "px-2.5",
          triggerClassName,
        )}
      >
        <Search className="size-3.5 shrink-0" />
        {!compactTrigger && <span className="hidden md:inline">Search…</span>}
        <kbd className="hidden rounded border border-border/80 bg-muted/70 px-1.5 py-0.5 font-mono text-[10px] leading-none font-medium text-muted-foreground sm:inline-block">
          ⌘K
        </kbd>
      </button>

      <DialogPrimitive.Portal>
        <DialogPrimitive.Backdrop className="fixed inset-0 z-50 bg-black/55 backdrop-blur-xs transition-opacity data-[ending-style]:opacity-0 data-[starting-style]:opacity-0" />
        <DialogPrimitive.Popup
          data-slot="command-palette"
          aria-label="Quick switcher"
          className="fixed top-[14vh] left-1/2 z-50 flex max-h-[72dvh] w-[min(92vw,560px)] -translate-x-1/2 flex-col overflow-hidden rounded-xl border border-border bg-popover text-popover-foreground shadow-2xl outline-none transition-all data-[ending-style]:scale-95 data-[ending-style]:opacity-0 data-[starting-style]:scale-95 data-[starting-style]:opacity-0"
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              if (grouped.ordered.length > 0) {
                setActiveIndex((prev) => (prev + 1) % grouped.ordered.length);
              }
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              if (grouped.ordered.length > 0) {
                setActiveIndex((prev) => (prev - 1 + grouped.ordered.length) % grouped.ordered.length);
              }
            } else if (e.key === "Enter") {
              if (!activeItem) return;
              e.preventDefault();
              closeAndRun(() => activeItem.onSelect({ shiftKey: e.shiftKey }));
            }
          }}
        >
          <div className="flex items-center gap-2.5 border-b border-border/80 px-3.5 py-2.5">
            <Search className="size-4 shrink-0 text-muted-foreground" />
            <input
              ref={inputRef}
              type="text"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setActiveIndex(0);
              }}
              placeholder="Jump to a database, view, setting, or action…"
              aria-label="Search databases, views, settings, and actions"
              className="w-full min-w-0 bg-transparent text-sm text-foreground placeholder:text-muted-foreground/75 focus:outline-none"
            />
            {loadingDatabases && (
              <Loader2 className="size-3.5 shrink-0 animate-spin text-muted-foreground" />
            )}
            <kbd className="rounded border border-border/80 bg-muted/70 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
              ESC
            </kbd>
          </div>

          <div
            ref={listRef}
            role="listbox"
            aria-label="Quick switcher results"
            className="min-h-0 flex-1 overflow-y-auto p-1.5"
          >
            {grouped.sections.length === 0 ? (
              <div className="py-10 text-center text-sm text-muted-foreground">
                No matches for &ldquo;{query.trim()}&rdquo;.
              </div>
            ) : (
              grouped.sections.map(({ group, entries }) => (
                <div key={group} className="mb-1.5 last:mb-0">
                  <div className="px-2.5 py-1 text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                    {group}
                  </div>
                  <div className="space-y-0.5">
                    {entries.map(({ item, flatIndex }) => {
                      const Icon = item.icon;
                      const isSelected = flatIndex === activeIndex;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          role="option"
                          aria-selected={isSelected}
                          data-palette-idx={flatIndex}
                          onMouseEnter={() => setActiveIndex(flatIndex)}
                          onClick={(e) =>
                            closeAndRun(() => item.onSelect({ shiftKey: e.shiftKey }))
                          }
                          className={cn(
                            "flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm transition-colors outline-none",
                            isSelected
                              ? "bg-accent text-accent-foreground"
                              : "text-popover-foreground hover:bg-accent/60",
                          )}
                        >
                          <Icon
                            className={cn(
                              "size-4 shrink-0",
                              isSelected ? "text-primary" : "text-muted-foreground",
                            )}
                          />
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              <span className="truncate font-medium">{item.label}</span>
                              {item.starred && (
                                <span className="inline-flex items-center gap-0.5 rounded-full border border-amber-500/35 bg-amber-500/12 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-200">
                                  <Star className="size-2.5 fill-current" />
                                  Starred
                                </span>
                              )}
                              {item.active && (
                                <span className="rounded-full border border-primary/35 bg-primary/15 px-1.5 py-0.5 text-[10px] font-medium text-primary dark:text-pink-200">
                                  Active
                                </span>
                              )}
                            </div>
                            {item.subtitle && (
                              <div className="truncate text-xs text-muted-foreground">
                                {item.subtitle}
                              </div>
                            )}
                          </div>
                          {item.hasSite && isSelected && (
                            <span className="hidden shrink-0 items-center gap-1 rounded border border-border/80 bg-background/70 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground sm:inline-flex">
                              <ExternalLink className="size-2.5" />
                              ⇧↵ Site
                            </span>
                          )}
                          {isSelected && (
                            <CornerDownLeft className="size-3.5 shrink-0 text-muted-foreground" />
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))
            )}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/80 bg-muted/30 px-3.5 py-2 text-[11px] text-muted-foreground">
            <div className="flex items-center gap-3">
              <span>
                <kbd className="font-mono">↑↓</kbd> navigate
              </span>
              <span>
                <kbd className="font-mono">↵</kbd> open
              </span>
              {activeItem?.hasSite && (
                <span>
                  <kbd className="font-mono">⇧↵</kbd> live site
                </span>
              )}
            </div>
            <span>
              <kbd className="font-mono">⌘K</kbd> toggle
            </span>
          </div>
        </DialogPrimitive.Popup>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
