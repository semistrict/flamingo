import type { useNavigate } from "@tanstack/react-router";
import { Database, Globe } from "lucide-react";
import type { ThemeAppearance } from "@flamingo/protocol";
import type { ConsoleDatabaseItem } from "@/server/console-fns.ts";
import { databaseSitePath } from "@/components/home/home-helpers.ts";
import {
  CURRENT_DB_JUMPS,
  buildActionItems,
  buildSettingsItems,
  buildViewItems,
} from "./static-items";
import type { PaletteItem, PaletteRouteContext } from "./types";

type NavigateFn = ReturnType<typeof useNavigate>;

export function resolveRouteContext(
  pathname: string,
  currentDatabaseId?: string,
): PaletteRouteContext {
  const match = /^\/console\/databases\/([^/]+)(?:\/([^/]+))?\/?$/.exec(pathname);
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
}

export function buildPaletteItems({
  appearance,
  effectiveDatabases,
  effectiveOrgId,
  navigate,
  onCreateDatabase,
  routeContext,
}: {
  appearance: ThemeAppearance;
  effectiveDatabases: ReadonlyArray<ConsoleDatabaseItem>;
  effectiveOrgId?: string;
  navigate: NavigateFn;
  onCreateDatabase?: () => void;
  routeContext: PaletteRouteContext;
}): PaletteItem[] {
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
              to: "/console/databases/$databaseId/$tab",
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
        void navigate({ to: "/console/databases/$databaseId", params: { databaseId: db.id } });
      },
    };
  });

  return [
    ...currentDbItems,
    ...dbItems,
    ...buildViewItems(navigate),
    ...buildSettingsItems(navigate),
    ...buildActionItems({ appearance, navigate, onCreateDatabase }),
  ];
}
