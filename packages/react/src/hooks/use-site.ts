import { useSyncExternalStore } from "react";
import type { FlamingoClient, FlamingoSite, SiteLocation } from "@flamingo/client";
import { useConnection } from "../app/connection.ts";

/** The site's database, and the site itself. Connected before your app renders, and the same on every render. */
export function useSite(): { readonly db: FlamingoClient; readonly site: FlamingoSite } {
  return useConnection("useSite()").client;
}

/** Who is viewing the page: `{ uid, name, principalType }`. */
export function useViewer(): FlamingoSite["viewer"] {
  return useConnection("useViewer()").client.site.viewer;
}

/** Where in the site the viewer is: `path`, `params`, `hash` and so on. Follows links, `site.navigate()` and Back. */
export function useLocation(): SiteLocation {
  const { location } = useConnection("useLocation()");
  return useSyncExternalStore(location.subscribe, location.get);
}
