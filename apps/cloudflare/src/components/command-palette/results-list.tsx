import type { RefObject } from "react";
import { CornerDownLeft, ExternalLink, Star } from "lucide-react";
import { cn } from "@/lib/utils";
import type { PaletteSection } from "./types";

export function CommandPaletteResults({
  listRef,
  sections,
  query,
  activeIndex,
  onSelectIndex,
  onRunItem,
}: {
  listRef: RefObject<HTMLDivElement | null>;
  sections: PaletteSection[];
  query: string;
  activeIndex: number;
  onSelectIndex: (index: number) => void;
  onRunItem: (fn: () => void) => void;
}) {
  return (
    <div
      ref={listRef}
      role="listbox"
      aria-label="Quick switcher results"
      className="min-h-0 flex-1 overflow-y-auto p-1.5"
    >
      {sections.length === 0 ? (
        <div className="py-10 text-center text-sm text-muted-foreground">
          No matches for &ldquo;{query.trim()}&rdquo;.
        </div>
      ) : (
        sections.map(({ group, entries }) => (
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
                    onMouseEnter={() => onSelectIndex(flatIndex)}
                    onClick={(e) => onRunItem(() => item.onSelect({ shiftKey: e.shiftKey }))}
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
  );
}
