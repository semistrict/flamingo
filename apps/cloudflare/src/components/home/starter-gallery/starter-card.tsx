import { Check, ExternalLink, KeyRound, Loader2, SlidersHorizontal, Sparkles } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { CATEGORY_META, connectionLabel, type StarterCatalogEntry } from "./helpers";

export function StarterCard({
  starter,
  installing,
  disabled,
  compact = false,
  onInstall,
  onCustomize,
}: {
  starter: StarterCatalogEntry;
  installing: boolean;
  disabled: boolean;
  compact?: boolean;
  onInstall: (starter: StarterCatalogEntry) => void;
  onCustomize?: (starter: StarterCatalogEntry) => void;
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

        {onCustomize ? (
          <Button
            size="sm"
            variant="ghost"
            disabled={disabled}
            onClick={() => onCustomize(starter)}
            className="text-xs text-muted-foreground hover:text-primary"
          >
            <SlidersHorizontal className="size-3" />
            <span>Customize</span>
          </Button>
        ) : (
          <a
            href={`/templates/${encodeURIComponent(starter.slug)}/use`}
            className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground transition-colors hover:text-primary"
          >
            <span>Customize</span>
            <ExternalLink className="size-3" />
          </a>
        )}
      </div>
    </article>
  );
}
