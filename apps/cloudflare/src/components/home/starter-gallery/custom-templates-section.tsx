import { Link } from "@tanstack/react-router";
import { CopyPlus, LayoutTemplate, Loader2, SlidersHorizontal } from "lucide-react";
import type { DatabaseTemplateInfo } from "@flamingo/protocol";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";

export function CustomTemplatesSection({
  title,
  orgId,
  templates,
  installingRef,
  onInstall,
  onCustomize,
}: {
  title?: string;
  orgId: string;
  templates: DatabaseTemplateInfo[];
  installingRef: string | null;
  onInstall: (templateRef: string) => void;
  onCustomize?: (templateRef: string) => void;
}) {
  if (templates.length === 0) return null;

  const heading =
    title ??
    (templates.every((t) => t.orgId === orgId)
      ? "Organization templates"
      : "Organization & Featured Templates");

  return (
    <section className="space-y-3 border-t border-border/60 pt-6">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-foreground">{heading}</h2>
        <span className="text-xs text-muted-foreground">
          {templates.length} {templates.length === 1 ? "template" : "templates"}
        </span>
      </div>
      <div className="grid gap-4 lg:grid-cols-2">
        {templates.map((tmpl) => {
          const ref = `${tmpl.orgId}/${tmpl.databaseId}`;
          const isOwn = tmpl.orgId === orgId;
          const isInstalling = installingRef === ref;
          return (
            <article
              key={ref}
              className="flex min-w-0 flex-col justify-between gap-4 rounded-xl border border-border/85 bg-card/80 p-4 transition-colors hover:border-primary/40 hover:bg-card"
            >
              <div className="min-w-0 space-y-1.5">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="truncate text-sm font-semibold text-foreground">{tmpl.title}</h3>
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
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-3">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    size="sm"
                    disabled={installingRef !== null}
                    onClick={() => onInstall(ref)}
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
                  {onCustomize && (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={installingRef !== null}
                      onClick={() => onCustomize(ref)}
                      className="text-xs text-muted-foreground hover:text-primary"
                    >
                      <SlidersHorizontal className="size-3" />
                      <span>Customize</span>
                    </Button>
                  )}
                </div>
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
  );
}
