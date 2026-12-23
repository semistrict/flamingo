import { useEffect, useMemo, useState, type FormEvent } from "react";
import { Bookmark, BookmarkPlus, ChevronDown, ChevronRight, Link2, Trash2 } from "lucide-react";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  Popover,
  PopoverContent,
  PopoverDescription,
  PopoverTitle,
  PopoverTrigger,
} from "@/components/ui/popover";
import { toastManager } from "@/components/ui/toast";
import {
  SAVED_QUERY_NAME_MAX_LENGTH,
  buildShareableInspectorQueryUrl,
  deleteSavedQuery,
  loadSavedQueries,
  saveQuery,
  type SavedInspectorQuery,
} from "@/lib/saved-queries.ts";

export interface SavedQueriesBarProps {
  databaseId: string;
  selectedCollection: string | null;
  searchQuery: string;
  onApplyQuery: (collection: string, query: string) => void;
}

function SavedQueryRow({
  item,
  showCollection,
  onApply,
  onCopyLink,
  onDelete,
}: {
  item: SavedInspectorQuery;
  showCollection: boolean;
  onApply: (item: SavedInspectorQuery) => void;
  onCopyLink: (item: SavedInspectorQuery) => void;
  onDelete: (item: SavedInspectorQuery) => void;
}) {
  return (
    <div className="group flex items-start gap-1 rounded-lg border border-border/70 bg-background/60 p-1.5 transition-colors hover:border-primary/35 hover:bg-accent/50">
      <button
        type="button"
        onClick={() => onApply(item)}
        className="min-w-0 flex-1 rounded-md px-1 py-0.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
      >
        <div className="flex items-center gap-1.5">
          <span className="truncate text-xs font-medium text-foreground">{item.name}</span>
          {showCollection && (
            <Badge variant="outline" className="max-w-28 shrink-0 truncate font-mono text-[9px]">
              {item.collection}
            </Badge>
          )}
        </div>
        <code className="mt-0.5 block truncate font-mono text-[10px] text-muted-foreground">
          {item.query}
        </code>
      </button>

      <div className="flex shrink-0 items-center gap-0.5 pt-0.5">
        <Button
          type="button"
          size="xs"
          variant="ghost"
          aria-label={`Copy shareable link for ${item.name}`}
          title="Copy link"
          onClick={() => onCopyLink(item)}
          className="size-6 p-0 text-muted-foreground hover:text-foreground"
        >
          <Link2 className="size-3" />
        </Button>
        <Button
          type="button"
          size="xs"
          variant="ghost"
          aria-label={`Delete saved query ${item.name}`}
          title="Delete saved query"
          onClick={() => onDelete(item)}
          className="size-6 p-0 text-muted-foreground hover:text-destructive"
        >
          <Trash2 className="size-3" />
        </Button>
      </div>
    </div>
  );
}

/**
 * Compact saved-query popover and save dialog rendered below the Records Inspector
 * search bar. Persists per-database queries in localStorage and generates shareable links.
 */
export function SavedQueriesBar({
  databaseId,
  selectedCollection,
  searchQuery,
  onApplyQuery,
}: SavedQueriesBarProps) {
  const [queries, setQueries] = useState<SavedInspectorQuery[]>([]);
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [showOtherCollections, setShowOtherCollections] = useState(false);
  const [saveDialogOpen, setSaveDialogOpen] = useState(false);
  const [draftName, setDraftName] = useState("");
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    setQueries(loadSavedQueries(databaseId));
  }, [databaseId]);

  const trimmedQuery = searchQuery.trim();
  const canSave = Boolean(selectedCollection && trimmedQuery.length > 0);

  const { currentQueries, otherQueries } = useMemo(() => {
    const current: SavedInspectorQuery[] = [];
    const other: SavedInspectorQuery[] = [];
    for (const item of queries) {
      if (selectedCollection && item.collection === selectedCollection) {
        current.push(item);
      } else {
        other.push(item);
      }
    }
    return { currentQueries: current, otherQueries: other };
  }, [queries, selectedCollection]);

  const existingMatch = useMemo(() => {
    const normalized = draftName.trim().toLowerCase();
    if (!normalized || !selectedCollection) return null;
    return (
      queries.find(
        (item) =>
          item.collection === selectedCollection && item.name.toLowerCase() === normalized,
      ) ?? null
    );
  }, [draftName, queries, selectedCollection]);

  function openSaveDialog() {
    setSaveError(null);
    setDraftName("");
    setSaveDialogOpen(true);
  }

  function handleSaveSubmit(e: FormEvent) {
    e.preventDefault();
    if (!selectedCollection) return;
    const result = saveQuery(databaseId, {
      name: draftName,
      collection: selectedCollection,
      query: trimmedQuery,
    });
    if (!result.ok) {
      setSaveError(result.error);
      return;
    }
    setQueries(result.queries);
    setSaveDialogOpen(false);
    setDraftName("");
    setSaveError(null);
    toastManager.add({
      title: result.updated
        ? `Updated saved query "${result.query.name}"`
        : `Saved query "${result.query.name}"`,
      description: `${result.query.collection} · ${result.query.query}`,
      type: "success",
    });
  }

  function handleApply(item: SavedInspectorQuery) {
    setPopoverOpen(false);
    onApplyQuery(item.collection, item.query);
  }

  async function handleCopyLink(item: SavedInspectorQuery) {
    try {
      const originPath =
        typeof window !== "undefined" ? window.location.href : `/console/databases/${databaseId}`;
      const url = buildShareableInspectorQueryUrl(originPath, item.collection, item.query);
      await navigator.clipboard.writeText(url);
      toastManager.add({
        title: `Copied link for "${item.name}"`,
        type: "success",
      });
    } catch (err) {
      toastManager.add({
        title: "Could not copy link",
        description: err instanceof Error ? err.message : "Clipboard access denied",
        type: "error",
      });
    }
  }

  function handleDelete(item: SavedInspectorQuery) {
    const next = deleteSavedQuery(databaseId, item.id);
    setQueries(next);
    toastManager.add({
      title: `Deleted saved query "${item.name}"`,
      type: "success",
    });
  }

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <Popover
          open={popoverOpen}
          onOpenChange={(open) => {
            setPopoverOpen(open);
            if (open) setQueries(loadSavedQueries(databaseId));
          }}
        >
          <PopoverTrigger
            render={
              <Button
                type="button"
                size="xs"
                variant="outline"
                className="h-6.5 gap-1.5 px-2 text-[11px] font-medium"
              />
            }
          >
            <Bookmark className="size-3 text-muted-foreground" />
            <span>Saved queries</span>
            {queries.length > 0 && (
              <Badge
                variant="secondary"
                className="h-4 min-w-4 rounded-full px-1 font-mono text-[10px] leading-none tabular-nums"
              >
                {queries.length}
              </Badge>
            )}
          </PopoverTrigger>
          <PopoverContent align="start" className="w-80 space-y-3 p-3">
            <div>
              <PopoverTitle className="text-xs">Saved queries</PopoverTitle>
              <PopoverDescription className="text-[11px]">
                Reuse filters in this database or copy a shareable link.
              </PopoverDescription>
            </div>

            {queries.length === 0 ? (
              <div className="rounded-lg border border-dashed border-border px-3 py-4 text-center text-[11px] text-muted-foreground">
                No saved queries yet. Enter a search or <code className="font-mono">field==value</code> filter and click Save query.
              </div>
            ) : (
              <div className="max-h-64 space-y-2.5 overflow-y-auto pr-0.5">
                {selectedCollection && (
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-[10px] font-semibold tracking-wider text-muted-foreground uppercase">
                      <span className="truncate">{selectedCollection}</span>
                      <span className="font-mono">{currentQueries.length}</span>
                    </div>
                    {currentQueries.length === 0 ? (
                      <p className="px-1 text-[11px] text-muted-foreground">
                        No saved queries for this collection.
                      </p>
                    ) : (
                      <div className="space-y-1">
                        {currentQueries.map((item) => (
                          <SavedQueryRow
                            key={item.id}
                            item={item}
                            showCollection={false}
                            onApply={handleApply}
                            onCopyLink={(q) => void handleCopyLink(q)}
                            onDelete={handleDelete}
                          />
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {otherQueries.length > 0 && (
                  <div className="space-y-1.5 border-t border-border/70 pt-2">
                    <button
                      type="button"
                      onClick={() => setShowOtherCollections((prev) => !prev)}
                      className="flex w-full items-center justify-between text-[10px] font-semibold tracking-wider text-muted-foreground uppercase transition-colors hover:text-foreground"
                    >
                      <span className="inline-flex items-center gap-1">
                        {showOtherCollections || !selectedCollection ? (
                          <ChevronDown className="size-3" />
                        ) : (
                          <ChevronRight className="size-3" />
                        )}
                        <span>Other collections</span>
                      </span>
                      <span className="font-mono">{otherQueries.length}</span>
                    </button>
                    {(showOtherCollections || !selectedCollection) && (
                      <div className="space-y-1">
                        {otherQueries.map((item) => (
                          <SavedQueryRow
                            key={item.id}
                            item={item}
                            showCollection={true}
                            onApply={handleApply}
                            onCopyLink={(q) => void handleCopyLink(q)}
                            onDelete={handleDelete}
                          />
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </PopoverContent>
        </Popover>

        {canSave && (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={openSaveDialog}
            className="h-6.5 gap-1 px-2 text-[11px] text-primary hover:bg-primary/10 hover:text-primary"
          >
            <BookmarkPlus className="size-3" />
            <span>Save query</span>
          </Button>
        )}
      </div>

      <Dialog open={saveDialogOpen} onOpenChange={setSaveDialogOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Save query</DialogTitle>
            <DialogDescription>
              Save this filter to your browser for quick reuse and link sharing.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={handleSaveSubmit} className="space-y-3">
            {saveError && <Alert variant="destructive">{saveError}</Alert>}
            <div className="space-y-1.5">
              <label htmlFor="saved-query-name" className="text-xs font-medium text-foreground">
                Name
              </label>
              <Input
                id="saved-query-name"
                value={draftName}
                onChange={(e) => {
                  setDraftName(e.target.value);
                  if (saveError) setSaveError(null);
                }}
                placeholder="e.g. Open high-priority tasks"
                maxLength={SAVED_QUERY_NAME_MAX_LENGTH}
                autoFocus
              />
              {existingMatch && (
                <p className="text-[11px] text-amber-700 dark:text-amber-300">
                  A query named &ldquo;{existingMatch.name}&rdquo; already exists in{" "}
                  <code className="font-mono">{existingMatch.collection}</code> — saving will update it.
                </p>
              )}
            </div>
            <div className="space-y-1 rounded-lg border border-border bg-muted/40 p-2.5 text-xs">
              <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                <span>Collection</span>
                <code className="truncate font-mono text-foreground">{selectedCollection}</code>
              </div>
              <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                <span>Filter</span>
                <code className="max-w-64 truncate font-mono text-foreground">{trimmedQuery}</code>
              </div>
            </div>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setSaveDialogOpen(false)}
              >
                Cancel
              </Button>
              <Button type="submit" size="sm" disabled={draftName.trim().length === 0}>
                {existingMatch ? "Update query" : "Save query"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}
