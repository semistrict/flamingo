import { Clock, Loader2, Plus, Search, X } from "lucide-react";
import type { CollectionNode } from "@/lib/collection-tree.ts";
import type { InspectorRecordItem } from "@/lib/inspector-records.ts";
import type { InspectorQueryExplain } from "@/server/inspector-fns.ts";
import { CollectionBreadcrumbs, CollectionSidebar } from "@/components/collection-navigation";
import { DocumentRow } from "@/components/inspector/record-views";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

/** Pane 1: Root collections sidebar with record-count badges and empty state. */
export function CollectionsPane({
  roots,
  selectedCollection,
  onSelectCollection,
  onCreateRecord,
}: {
  roots: readonly CollectionNode[];
  selectedCollection: string | null;
  onSelectCollection: (collection: string) => void;
  onCreateRecord: () => void;
}) {
  return (
    <aside className="flex max-h-56 flex-col border-b border-border bg-background/40 lg:max-h-none lg:border-r lg:border-b-0">
      <div className="flex items-center justify-between border-b border-border/80 px-3.5 py-2.5">
        <span className="text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
          Collections
        </span>
        <span className="font-mono text-[11px] text-muted-foreground">{roots.length}</span>
      </div>

      <div className="flex-1 space-y-4 overflow-y-auto p-2.5">
        {roots.length === 0 ? (
          <div className="px-2 py-6 text-center text-xs text-muted-foreground">
            No collections yet.
            <div className="mt-2">
              <Button size="xs" onClick={onCreateRecord}>
                <Plus className="size-3" />
                Create Record
              </Button>
            </div>
          </div>
        ) : (
          <CollectionSidebar
            roots={roots}
            selectedCollection={selectedCollection}
            onOpen={onSelectCollection}
          />
        )}
      </div>
    </aside>
  );
}

/** Pane 2: Documents list with breadcrumbs, server-side search, query plan, and cursor pagination. */
export function RecordsListPane({
  selectedCollection,
  records,
  filteredRecords,
  dataLessDocumentIds,
  filteredDataLessIds,
  subcollectionCounts,
  recordsTruncated,
  nextCursor,
  queryExplain,
  loadingRecords,
  loadingMore,
  recordsError,
  searchQuery,
  searchingServer,
  activeServerSearch,
  selectedDocumentPath,
  flashedPaths,
  onSelectCollection,
  onSearchQueryChange,
  onSelectPath,
  onLoadMore,
}: {
  selectedCollection: string | null;
  records: InspectorRecordItem[];
  filteredRecords: InspectorRecordItem[];
  dataLessDocumentIds: string[];
  filteredDataLessIds: string[];
  subcollectionCounts: Map<string, number>;
  recordsTruncated: boolean;
  nextCursor: string | null;
  queryExplain: InspectorQueryExplain | null;
  loadingRecords: boolean;
  loadingMore: boolean;
  recordsError: string | null;
  searchQuery: string;
  searchingServer: boolean;
  activeServerSearch: string;
  selectedDocumentPath: string | null;
  flashedPaths: Map<string, "create" | "update">;
  onSelectCollection: (collection: string, document?: string) => void;
  onSearchQueryChange: (value: string) => void;
  onSelectPath: (path: string) => void;
  onLoadMore: () => void;
}) {
  return (
    <section className="flex max-h-72 flex-col border-b border-border bg-background/20 lg:max-h-none lg:border-r lg:border-b-0">
      <div className="space-y-2 border-b border-border/80 px-3 py-2.5">
        <div className="flex items-center justify-between gap-2">
          {selectedCollection ? (
            <CollectionBreadcrumbs
              collection={selectedCollection}
              onOpen={onSelectCollection}
            />
          ) : (
            <span className="font-mono text-xs font-semibold text-foreground">Documents</span>
          )}
          <span
            className="shrink-0 font-mono text-[11px] text-muted-foreground"
            title={recordsTruncated ? `Showing the first ${records.length} records` : undefined}
          >
            {filteredRecords.length}/{records.length}
            {recordsTruncated ? "+" : ""}
          </span>
        </div>
        <div className="relative">
          {searchingServer ? (
            <Loader2 className="pointer-events-none absolute top-2 left-2.5 size-3.5 animate-spin text-primary" />
          ) : (
            <Search className="pointer-events-none absolute top-2 left-2.5 size-3.5 text-muted-foreground" />
          )}
          <Input
            value={searchQuery}
            onChange={(e) => onSearchQueryChange(e.target.value)}
            placeholder="Search records or field==value…"
            aria-label="Search collection records"
            className="h-9 pr-7 pl-8 sm:h-7.5 sm:text-xs"
          />
          {searchQuery.length > 0 && (
            <button
              type="button"
              onClick={() => onSearchQueryChange("")}
              aria-label="Clear search"
              title="Clear search"
              className="absolute top-1.5 right-1.5 inline-flex size-5 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <X className="size-3" />
            </button>
          )}
        </div>
        {queryExplain && !recordsError && (
          <div className="flex items-center justify-between gap-2 text-[10px] text-muted-foreground">
            <Badge
              variant={queryExplain.mode === "indexed" ? "success" : "outline"}
              className="px-1.5 py-0 text-[10px] font-medium"
              title={`Query plan: ${queryExplain.indexUsed}`}
            >
              {queryExplain.mode === "indexed" ? "Indexed" : "Scan"}
            </Badge>
            <span className="truncate font-mono" title={queryExplain.indexUsed}>
              {queryExplain.rowsScanned} scanned
            </span>
          </div>
        )}
      </div>

      <div className="flex-1 divide-y divide-border/60 overflow-y-auto">
        {loadingRecords ? (
          <div className="flex items-center gap-2 px-4 py-8 text-xs text-muted-foreground">
            <Loader2 className="size-3.5 animate-spin" />
            <span>Loading {selectedCollection}…</span>
          </div>
        ) : recordsError ? (
          <div
            role="alert"
            className="m-3 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2.5 text-xs"
          >
            <p className="font-medium text-destructive">Could not list {selectedCollection}</p>
            <p className="mt-1 whitespace-pre-wrap break-words text-muted-foreground">
              {recordsError}
            </p>
          </div>
        ) : filteredRecords.length === 0 && filteredDataLessIds.length === 0 ? (
          <div className="space-y-2 px-4 py-10 text-center text-xs text-muted-foreground">
            <div>
              {activeServerSearch
                ? `No documents match "${activeServerSearch}".`
                : records.length === 0 && dataLessDocumentIds.length === 0
                  ? "No documents in this collection."
                  : "No documents match your filter."}
            </div>
            {nextCursor !== null && (
              <Button size="xs" variant="outline" disabled={loadingMore} onClick={onLoadMore}>
                {loadingMore ? (
                  <>
                    <Loader2 className="size-3 animate-spin" />
                    <span>Searching more…</span>
                  </>
                ) : (
                  <span>Load more</span>
                )}
              </Button>
            )}
          </div>
        ) : (
          <>
            {filteredRecords.map((rec) => (
              <DocumentRow
                key={rec.path}
                id={rec.id}
                selected={selectedDocumentPath === rec.path}
                flash={flashedPaths.get(rec.path)}
                subcollections={subcollectionCounts.get(rec.id) ?? 0}
                onSelect={() => onSelectPath(rec.path)}
                badge={`v${rec.version}`}
              >
                <div className="truncate text-xs text-muted-foreground">{rec.preview}</div>
                <div className="flex items-center gap-1.5 font-mono text-[10px] text-muted-foreground/75">
                  <Clock className="size-2.5" />
                  <span>{rec.updatedAt.slice(0, 19).replace("T", " ")}</span>
                </div>
              </DocumentRow>
            ))}
            {filteredDataLessIds.map((id) => {
              const path = `${selectedCollection}/${id}`;
              return (
                <DocumentRow
                  key={path}
                  id={id}
                  dataLess
                  selected={selectedDocumentPath === path}
                  subcollections={subcollectionCounts.get(id) ?? 0}
                  onSelect={() => onSelectPath(path)}
                >
                  <div className="truncate text-xs text-muted-foreground italic">
                    {recordsTruncated ? "Not in the listed records" : "No data"} · holds
                    subcollections
                  </div>
                </DocumentRow>
              );
            })}
            {nextCursor !== null && (
              <div className="p-2.5 text-center">
                <Button
                  size="xs"
                  variant="outline"
                  className="w-full"
                  disabled={loadingMore}
                  onClick={onLoadMore}
                >
                  {loadingMore ? (
                    <>
                      <Loader2 className="size-3 animate-spin" />
                      <span>Loading more…</span>
                    </>
                  ) : (
                    <span>Load more</span>
                  )}
                </Button>
              </div>
            )}
          </>
        )}
      </div>
    </section>
  );
}
