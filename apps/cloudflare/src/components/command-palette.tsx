import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { Loader2, Search } from "lucide-react";
import { getHomeState, type ConsoleDatabaseItem } from "@/server/console-fns.ts";
import { useAppearance } from "@/components/appearance-toggle";
import { cn } from "@/lib/utils";
import { buildPaletteItems } from "./command-palette/build-items";
import { resolveRouteContext } from "./command-palette/route-context";
import { filterPaletteItems, groupPaletteItems } from "./command-palette/fuzzy";
import { CommandPaletteResults } from "./command-palette/results-list";
import {
  PENDING_CONSOLE_ACTION_KEY,
  type CommandPaletteProps,
  type PaletteItem,
} from "./command-palette/types";

export { PENDING_CONSOLE_ACTION_KEY, type CommandPaletteProps };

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

  const routeContext = useMemo(
    () => resolveRouteContext({ pathname: location.pathname, searchStr: location.searchStr }, currentDatabaseId),
    [currentDatabaseId, location.pathname, location.searchStr],
  );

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

  const allItems = useMemo<PaletteItem[]>(
    () =>
      buildPaletteItems({
        appearance,
        effectiveDatabases,
        effectiveOrgId,
        navigate,
        onCreateDatabase,
        routeContext,
      }),
    [appearance, effectiveDatabases, effectiveOrgId, navigate, onCreateDatabase, routeContext],
  );

  const filteredItems = useMemo(() => filterPaletteItems(allItems, query), [allItems, query]);
  const grouped = useMemo(() => groupPaletteItems(filteredItems), [filteredItems]);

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
          "inline-flex h-8 shrink-0 items-center rounded-lg text-xs text-muted-foreground transition-colors focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none",
          compactTrigger
            ? "gap-1.5 border border-border bg-card/80 px-2.5 hover:border-border/80 hover:bg-accent hover:text-foreground"
            : "w-8 justify-center border border-border/80 bg-card/70 px-0 shadow-2xs hover:border-primary/40 hover:bg-accent/70 hover:text-foreground sm:w-44 sm:justify-between sm:px-2.5 md:w-56",
          triggerClassName,
        )}
      >
        {compactTrigger ? (
          <>
            <Search className="size-3.5 shrink-0" />
            <kbd className="hidden rounded border border-border/80 bg-muted/70 px-1.5 py-0.5 font-mono text-[10px] leading-none font-medium text-muted-foreground sm:inline-block">
              ⌘K
            </kbd>
          </>
        ) : (
          <>
            <span className="flex items-center gap-2">
              <Search className="size-3.5 shrink-0" />
              <span className="hidden sm:inline">Search…</span>
            </span>
            <kbd className="hidden rounded border border-border/80 bg-muted/70 px-1.5 py-0.5 font-mono text-[10px] leading-none font-medium text-muted-foreground sm:inline-block">
              ⌘K
            </kbd>
          </>
        )}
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
                setActiveIndex(
                  (prev) => (prev - 1 + grouped.ordered.length) % grouped.ordered.length,
                );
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

          <CommandPaletteResults
            listRef={listRef}
            sections={grouped.sections}
            query={query}
            activeIndex={activeIndex}
            onSelectIndex={setActiveIndex}
            onRunItem={closeAndRun}
          />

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
