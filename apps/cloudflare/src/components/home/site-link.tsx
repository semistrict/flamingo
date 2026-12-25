import type { ComponentProps } from "react";
import { Link } from "@tanstack/react-router";
import type { ConsoleDatabaseItem } from "@/server/console-fns.ts";

interface SiteLinkProps extends Omit<ComponentProps<"a">, "href" | "onClick"> {
  db: ConsoleDatabaseItem;
  /** The live site's address; `null` while nothing is published. */
  siteHref: string | null;
  onOpenSite: (db: ConsoleDatabaseItem) => void;
}

/** Opens a site: its live pages in a new tab, or its Console while it has none. */
export function SiteLink({ db, siteHref, onOpenSite, ...props }: SiteLinkProps) {
  return siteHref ? (
    <a {...props} href={siteHref} target="_blank" rel="noreferrer" onClick={() => onOpenSite(db)} />
  ) : (
    <Link {...props} to="/console/sites/$siteId" params={{ siteId: db.id }} />
  );
}
