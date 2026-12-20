import { Fragment, useMemo, type ReactNode } from "react";
import { ChevronRight, FolderOpen, Globe, Plus } from "lucide-react";
import { isReservedPath } from "@flamingo/protocol";
import {
  collectionBreadcrumbs,
  rootCollectionOf,
  type CollectionNode,
} from "@/lib/collection-tree.ts";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";

/** Open `collection`, optionally selecting one of its documents. */
export type OpenCollection = (collection: string, document?: string) => void;

function CollectionButton({
  node,
  active,
  icon,
  onOpen,
}: {
  node: CollectionNode;
  active: boolean;
  icon: ReactNode;
  onOpen: OpenCollection;
}) {
  return (
    <button
      type="button"
      onClick={() => onOpen(node.path)}
      className={`flex items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-xs transition-colors ${
        active
          ? "bg-primary/15 font-medium text-primary ring-1 ring-primary/35 dark:text-pink-100"
          : "text-muted-foreground hover:bg-muted/60 hover:text-foreground"
      }`}
    >
      <span className="flex min-w-0 items-center gap-2 truncate font-mono">
        {icon}
        <span className="truncate">{node.name}</span>
      </span>
      <Badge variant="secondary" className="shrink-0 px-1.5 py-0 font-mono text-[10px]">
        {node.count}
      </Badge>
    </button>
  );
}

/**
 * The top-level collections. Nested collections are reached through their documents; the root a
 * nested collection sits under stays highlighted while it is open.
 */
export function CollectionSidebar({
  roots,
  selectedCollection,
  onOpen,
}: {
  roots: readonly CollectionNode[];
  selectedCollection: string | null;
  onOpen: OpenCollection;
}) {
  const activeRoot = selectedCollection ? rootCollectionOf(selectedCollection) : null;
  const [dataRoots, siteRoots] = useMemo(
    () => [roots.filter((c) => !isReservedPath(c.path)), roots.filter((c) => isReservedPath(c.path))],
    [roots],
  );
  return (
    <>
      {dataRoots.length > 0 && (
        <nav className="flex flex-col gap-1">
          {dataRoots.map((node) => (
            <CollectionButton
              key={node.path}
              node={node}
              active={node.path === activeRoot}
              icon={<FolderOpen className="size-3.5 shrink-0 opacity-80" />}
              onOpen={onOpen}
            />
          ))}
        </nav>
      )}
      {siteRoots.length > 0 && (
        <div className="space-y-1.5">
          <div className="px-2 text-[10px] font-semibold tracking-wider text-muted-foreground/70 uppercase">
            Hosted Site
          </div>
          <nav className="flex flex-col gap-1">
            {siteRoots.map((node) => (
              <CollectionButton
                key={node.path}
                node={node}
                active={node.path === activeRoot}
                icon={<Globe className="size-3.5 shrink-0 text-primary" />}
                onOpen={onOpen}
              />
            ))}
          </nav>
        </div>
      )}
    </>
  );
}

/** The selected collection's path as a trail: collections open, document IDs open their parent with the document selected. */
export function CollectionBreadcrumbs({
  collection,
  onOpen,
}: {
  collection: string;
  onOpen: OpenCollection;
}) {
  const crumbs = collectionBreadcrumbs(collection);
  return (
    <nav aria-label="Collection path" className="flex min-w-0 flex-wrap items-center gap-0.5 font-mono text-xs">
      {crumbs.map((crumb, i) => {
        const last = i === crumbs.length - 1;
        return (
          <Fragment key={`${crumb.collection}:${crumb.document ?? ""}`}>
            {i > 0 && <ChevronRight className="size-3 shrink-0 text-muted-foreground/60" />}
            {last ? (
              <span aria-current="page" className="truncate font-semibold text-foreground">
                {crumb.label}
              </span>
            ) : (
              <button
                type="button"
                onClick={() => onOpen(crumb.collection, crumb.document)}
                className={`max-w-40 truncate rounded px-1 py-0.5 hover:bg-muted/60 hover:text-foreground ${
                  crumb.document ? "text-muted-foreground/80" : "text-muted-foreground"
                }`}
                title={crumb.document ?? crumb.collection}
              >
                {crumb.label}
              </button>
            )}
          </Fragment>
        );
      })}
    </nav>
  );
}

/** The selected document's subcollections, each opening on click, plus a way to start a new one. */
export function SubcollectionList({
  documentPath,
  subcollections,
  onOpen,
  onAdd,
}: {
  documentPath: string;
  subcollections: readonly CollectionNode[];
  onOpen: OpenCollection;
  onAdd: (collectionPrefix: string) => void;
}) {
  return (
    <section className="rounded-lg border border-border/80 bg-background/50">
      <div className="flex items-center justify-between gap-2 border-b border-border/80 bg-background/80 px-3 py-1.5">
        <span className="text-[11px] font-medium text-muted-foreground uppercase">
          Subcollections
        </span>
        <Button size="xs" variant="ghost" onClick={() => onAdd(`${documentPath}/`)}>
          <Plus className="size-3" />
          <span>Add</span>
        </Button>
      </div>
      {subcollections.length === 0 ? (
        <p className="px-3 py-2.5 text-xs text-muted-foreground">No subcollections.</p>
      ) : (
        <ul className="divide-y divide-border/60">
          {subcollections.map((node) => (
            <li key={node.path}>
              <button
                type="button"
                onClick={() => onOpen(node.path)}
                className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-xs hover:bg-muted/40"
              >
                <span className="flex min-w-0 items-center gap-2 font-mono text-foreground">
                  <FolderOpen className="size-3.5 shrink-0 opacity-80" />
                  <span className="truncate">{node.name}</span>
                </span>
                <span className="flex shrink-0 items-center gap-1.5 text-muted-foreground">
                  <span className="font-mono text-[11px]">
                    {node.count} {node.count === 1 ? "record" : "records"}
                  </span>
                  <ChevronRight className="size-3.5" />
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
