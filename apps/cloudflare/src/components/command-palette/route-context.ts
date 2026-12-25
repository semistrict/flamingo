import type { PaletteRouteContext } from "./types.ts";

/** The site and Inspector tab a Console address is in, however deep in the tab. */
export function resolveRouteContext(
  pathname: string,
  currentDatabaseId?: string,
): PaletteRouteContext {
  const match = /^\/console\/sites\/([^/]+)(?:\/([^/]+)(?:\/.*)?)?\/?$/.exec(pathname);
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
