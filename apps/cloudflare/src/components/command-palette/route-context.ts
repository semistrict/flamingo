import { resolveInspectorTab, validateInspectorSearch } from "../console-ux-helpers.ts";
import type { PaletteRouteContext } from "./types.ts";

/** The site and Inspector tab a Console address is in, however deep in the tab. */
export function resolveRouteContext(
  { pathname, searchStr }: { pathname: string; searchStr: string },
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
  const search = validateInspectorSearch(Object.fromEntries(new URLSearchParams(searchStr)));
  const activeTab =
    routeDbId && databaseId === routeDbId ? resolveInspectorTab(match?.[2], search) : undefined;
  return { databaseId, activeTab };
}
