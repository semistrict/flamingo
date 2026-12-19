import { useEffect, useMemo, useState } from "react";
import {
  Clock,
  Copy,
  Download,
  FileJson,
  FileSpreadsheet,
  Filter,
  Layers,
  Loader2,
  Plus,
  Search,
  Upload,
  X,
  Zap,
} from "lucide-react";
import type { CollectionNode } from "@/lib/collection-tree.ts";
import type { InspectorRecordItem } from "@/lib/inspector-records.ts";
import type { InspectorQueryExplain } from "@/server/inspector-fns.ts";
import { CollectionBreadcrumbs, CollectionSidebar } from "@/components/collection-navigation";
import {
  DocumentRow,
  inferQuickFilterFacets,
  type QuickFilterFacet,
} from "@/components/inspector/record-views";
import { SavedQueriesBar } from "@/components/inspector/saved-queries-bar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "@/components/ui/menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

function QueryPlanPill({ explain }: { explain: InspectorQueryExplain }) {
  const isIndexed = explain.mode === "indexed";
  const tooltipText = [
    `Plan: ${explain.indexUsed}`,
    `Scanned: ${explain.rowsScanned} ${explain.rowsScanned === 1 ? "row" : "rows"}`,
    explain.scanLimit !== undefined ? `Scan limit: ${explain.scanLimit}` : null,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <div
            tabIndex={0}
            className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-border/80 bg-background/70 px-2 py-0.5 text-[10px] text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
          >
            <Badge
              variant={isIndexed ? "success" : "outline"}
              className="gap-1 border-0 bg-transparent px-0 py-0 text-[10px] font-semibold"
            >
              {isIndexed ? (
                <Zap className="size-2.5 shrink-0" />
              ) : (
                <Layers className="size-2.5 shrink-0" />
              )}
              <span>{isIndexed ? "Index" : "Scan"}</span>
            </Badge>
            <span className="text-border" aria-hidden="true">
              ·
            </span>
            <span className="truncate font-mono">
              {explain.rowsScanned}
              {!isIndexed && explain.scanLimit !== undefined ? `/${explain.scanLimit}` : ""} scanned
            </span>
          </div>
        }
      />
      <TooltipContent>{tooltipText}</TooltipContent>
    </Tooltip>
  );
}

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

/** Pane 2: Documents list with breadcrumbs, server-side search, quick filter chips, query plan, and pagination. */
export function RecordsListPane({
  databaseId,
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
  onApplySavedQuery,
  onSelectPath,
  onLoadMore,
  onOpenImport,
  onExportCsv,
  onExportJson,
  onCopyJson,
}: {
  databaseId: string;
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
  onApplySavedQuery: (collection: string, query: string) => void;
  onSelectPath: (path: string) => void;
  onLoadMore: () => void;
  onOpenImport: () => void;
  onExportCsv: () => void;
  onExportJson: () => void;
  onCopyJson: () => void;
}) {
  const liveFacets = useMemo(() => inferQuickFilterFacets(records), [records]);
  const [cachedFacets, setCachedFacets] = useState<{
    collection: string;
    facets: QuickFilterFacet[];
  } | null>(null);

  // Preserve facet chips discovered on the unfiltered collection page while toggling a chip filter.
  useEffect(() => {
    if (!selectedCollection) {
      setCachedFacets(null);
      return;
    }
    if (loadingRecords) return;
    if (!activeServerSearch) {
      setCachedFacets({ collection: selectedCollection, facets: liveFacets });
      return;
    }
    setCachedFacets((prev) => (prev && prev.collection !== selectedCollection ? null : prev));
  }, [selectedCollection, activeServerSearch, loadingRecords, liveFacets]);

  const displayedFacets =
    selectedCollection && cachedFacets?.collection === selectedCollection
      ? cachedFacets.facets
      : liveFacets;

  const trimmedSearch = searchQuery.trim();

  function handleToggleChip(expr: string) {
    onSearchQueryChange(trimmedSearch === expr ? "" : expr);
  }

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
            className="h-9 pr-8 pl-8 sm:h-7.5 sm:text-xs"
          />
          {searchQuery.length > 0 && (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => onSearchQueryChange("")}
              aria-label="Clear search"
              title="Clear search"
              className="absolute top-1.5 right-1 size-5 p-0 text-muted-foreground hover:text-foreground sm:top-1"
            >
              <X className="size-3" />
            </Button>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <SavedQueriesBar
            databaseId={databaseId}
            selectedCollection={selectedCollection}
            searchQuery={searchQuery}
            onApplyQuery={onApplySavedQuery}
          />
          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              type="button"
              variant="outline"
              size="xs"
              className="h-7 gap-1 px-2 text-[11px]"
              onClick={onOpenImport}
            >
              <Upload className="size-3" />
              <span>Import CSV</span>
            </Button>
            <Menu>
              <MenuTrigger
                render={
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    className="h-7 gap-1 px-2 text-[11px]"
                    disabled={filteredRecords.length === 0}
                  />
                }
              >
                <Download className="size-3" />
                <span>
                  {filteredRecords.length > 0
                    ? nextCursor !== null
                      ? `Export loaded (${filteredRecords.length})`
                      : `Export (${filteredRecords.length})`
                    : "Export"}
                </span>
              </MenuTrigger>
              <MenuContent align="end">
                <MenuItem onClick={onExportCsv}>
                  <FileSpreadsheet className="size-3.5" />
                  <span>Export CSV (.csv)</span>
                </MenuItem>
                <MenuItem onClick={onExportJson}>
                  <FileJson className="size-3.5" />
                  <span>Export JSON (.json)</span>
                </MenuItem>
                <MenuItem onClick={onCopyJson}>
                  <Copy className="size-3.5" />
                  <span>Copy JSON</span>
                </MenuItem>
              </MenuContent>
            </Menu>
          </div>
        </div>

        {displayedFacets.length > 0 && !recordsError && !loadingRecords && (
          <div className="space-y-1.5 pt-0.5" aria-label="Quick field filters">
            {displayedFacets.map((facet) => (
              <div key={facet.field} className="flex flex-wrap items-center gap-1">
                <span className="inline-flex items-center gap-1 pr-0.5 font-mono text-[10px] text-muted-foreground">
                  <Filter className="size-2.5 opacity-70" />
                  <span>{facet.field}:</span>
                </span>
                {facet.chips.map((chip) => {
                  const isActive = trimmedSearch === chip.expr;
                  return (
                    <Button
                      key={chip.expr}
                      type="button"
                      size="xs"
                      variant={isActive ? "default" : "outline"}
                      aria-pressed={isActive}
                      onClick={() => handleToggleChip(chip.expr)}
                      title={isActive ? `Clear filter ${chip.expr}` : `Filter by ${chip.expr}`}
                      className={`h-5 gap-1 rounded-full px-2 font-mono text-[10px] ${
                        isActive
                          ? "border border-primary/40 bg-primary/18 text-primary shadow-none hover:bg-primary/25 dark:text-pink-100"
                          : "border-border/80 bg-card/60 text-muted-foreground hover:border-primary/35 hover:text-foreground"
                      }`}
                    >
                      <span className="max-w-28 truncate">{chip.label}</span>
                      <span className="opacity-65">{chip.count}</span>
                    </Button>
                  );
                })}
              </div>
            ))}
          </div>
        )}

        {queryExplain && !recordsError && (
          <div className="flex items-center justify-between gap-2">
            <QueryPlanPill explain={queryExplain} />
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
