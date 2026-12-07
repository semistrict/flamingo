import { useEffect, useState, type FormEvent } from "react";
import { useServerFn } from "@tanstack/react-start";
import { FileEdit, Loader2, Plus, Search, Trash2 } from "lucide-react";
import type { ReadRecordAssetResult } from "@flamingo/protocol";
import { editInspectorAsset, readInspectorAssetText } from "@/server/inspector-fns.ts";
import type { InspectorRecordItem } from "@/lib/inspector-records.ts";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { toastManager } from "@/components/ui/toast";

interface EditRow {
  target: string;
  replacement: string;
  replaceAll: boolean;
}

interface AssetPartialEditDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  databaseId: string;
  record: InspectorRecordItem;
  field: string;
  assetId: string;
  onApplied: (updatedRecord: InspectorRecordItem) => void;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function AssetPartialEditDialog({
  open,
  onOpenChange,
  databaseId,
  record,
  field,
  assetId,
  onApplied,
}: AssetPartialEditDialogProps) {
  const readAssetFn = useServerFn(readInspectorAssetText);
  const editAssetFn = useServerFn(editInspectorAsset);

  const [assetInfo, setAssetInfo] = useState<ReadRecordAssetResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [searchTerm, setSearchTerm] = useState("");
  const [searching, setSearching] = useState(false);

  const [rows, setRows] = useState<EditRow[]>([
    { target: "", replacement: "", replaceAll: false },
  ]);
  const [applying, setApplying] = useState(false);
  const [applyError, setApplyError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    setApplyError(null);
    setSearchTerm("");
    setRows([{ target: "", replacement: "", replaceAll: false }]);

    readAssetFn({
      data: { databaseId, path: record.path, field, startLine: 1, endLine: 60 },
    })
      .then((res) => {
        if (cancelled) return;
        if (!res.ok) {
          setLoadError(res.error);
          setAssetInfo(null);
          return;
        }
        setAssetInfo(res.asset);
      })
      .catch((err) => {
        if (!cancelled) {
          setLoadError(err instanceof Error ? err.message : "Failed to load asset");
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [open, databaseId, record.path, field, assetId]);

  async function handleSearch(e: FormEvent) {
    e.preventDefault();
    const q = searchTerm.trim();
    if (!q || searching) return;
    setSearching(true);
    try {
      const res = await readAssetFn({
        data: { databaseId, path: record.path, field, query: q, startLine: 1, endLine: 40 },
      });
      if (!res.ok) {
        setLoadError(res.error);
        return;
      }
      setLoadError(null);
      setAssetInfo(res.asset);
    } finally {
      setSearching(false);
    }
  }

  function updateRow(idx: number, patch: Partial<EditRow>) {
    setRows((prev) => prev.map((r, i) => (i === idx ? { ...r, ...patch } : r)));
  }

  function addRow() {
    setRows((prev) => [...prev, { target: "", replacement: "", replaceAll: false }]);
  }

  function removeRow(idx: number) {
    setRows((prev) => (prev.length > 1 ? prev.filter((_, i) => i !== idx) : prev));
  }

  function useSnippetAsTarget(snippet: string) {
    setRows((prev) => {
      const emptyIdx = prev.findIndex((r) => !r.target.trim());
      if (emptyIdx !== -1) {
        return prev.map((r, i) => (i === emptyIdx ? { ...r, target: snippet } : r));
      }
      return [...prev, { target: snippet, replacement: snippet, replaceAll: false }];
    });
  }

  async function handleApply(e: FormEvent) {
    e.preventDefault();
    if (applying) return;
    const validEdits = rows
      .filter((r) => r.target.length > 0)
      .map((r) => ({
        target: r.target,
        replacement: r.replacement,
        ...(r.replaceAll ? { replaceAll: true } : {}),
      }));
    if (validEdits.length === 0) {
      setApplyError("Enter at least one Find target string.");
      return;
    }

    setApplying(true);
    setApplyError(null);
    try {
      const res = await editAssetFn({
        data: {
          databaseId,
          path: record.path,
          field,
          edits: validEdits,
          ifVersion: record.version,
        },
      });
      if (!res.ok) {
        setApplyError(res.error);
        return;
      }
      toastManager.add({
        title: `Edited ${res.filename} (${res.replacements} replacement${res.replacements === 1 ? "" : "s"})`,
        description: `${res.previousAssetId} → ${res.assetId}`,
        type: "success",
      });
      onApplied(res.record);
      onOpenChange(false);
    } finally {
      setApplying(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !applying && onOpenChange(next)}>
      <DialogContent className="max-h-[90vh] w-[min(95vw,760px)] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex flex-wrap items-center gap-2">
            <FileEdit className="size-4 text-primary" />
            <span>Partial Edit Asset</span>
            <Badge variant="outline" className="font-mono text-[11px]">
              {record.path}.{field}
            </Badge>
          </DialogTitle>
          <DialogDescription>
            Apply atomic find/replace edits directly to the R2 text asset — creates a new
            immutable R2 object and swaps <code className="font-mono text-xs">$asset</code> in one
            transaction.
          </DialogDescription>
        </DialogHeader>

        {loading ? (
          <div className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" />
            <span>Loading asset metadata &amp; preview…</span>
          </div>
        ) : loadError ? (
          <Alert variant="destructive">{loadError}</Alert>
        ) : assetInfo ? (
          <div className="min-w-0 space-y-4">
            {/* Asset metadata strip */}
            <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border/80 bg-background/60 px-3 py-2 text-xs">
              <strong className="text-foreground">{assetInfo.filename}</strong>
              <Badge variant="secondary" className="font-mono text-[10px]">
                {assetInfo.mimeType}
              </Badge>
              <span className="font-mono text-muted-foreground">
                {formatBytes(assetInfo.sizeBytes)} · {assetInfo.totalLines} lines
              </span>
              <code className="ml-auto font-mono text-[11px] text-muted-foreground">
                {assetInfo.assetId}
              </code>
            </div>

            {/* Search inside asset */}
            <form onSubmit={handleSearch} className="flex items-center gap-2">
              <div className="relative flex-1">
                <Search className="pointer-events-none absolute top-2.5 left-2.5 size-3.5 text-muted-foreground" />
                <Input
                  value={searchTerm}
                  onChange={(e) => setSearchTerm(e.target.value)}
                  placeholder="Search inside asset to find exact target text…"
                  className="pl-8 text-xs"
                />
              </div>
              <Button type="submit" size="sm" variant="outline" disabled={searching}>
                {searching ? <Loader2 className="size-3.5 animate-spin" /> : "Search"}
              </Button>
            </form>

            {/* Search Matches */}
            {assetInfo.matches && (
              <div className="space-y-1.5 rounded-lg border border-border/80 bg-background/70 p-2.5">
                <div className="text-[11px] font-medium text-muted-foreground">
                  {assetInfo.matches.length === 0
                    ? `No matches for "${searchTerm}"`
                    : `${assetInfo.matches.length} match${assetInfo.matches.length === 1 ? "" : "es"} (click a snippet to fill Find)`}
                </div>
                <div className="max-h-36 space-y-1 overflow-y-auto">
                  {assetInfo.matches.map((m, idx) => (
                    <button
                      key={`${m.line}:${m.column}:${idx}`}
                      type="button"
                      onClick={() => useSnippetAsTarget(m.snippet)}
                      className="flex w-full items-start gap-2 rounded px-2 py-1 text-left font-mono text-[11px] transition-colors hover:bg-primary/12"
                    >
                      <span className="shrink-0 text-primary">
                        L{m.line}:{m.column}
                      </span>
                      <span className="truncate text-foreground/90">{m.snippet}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* Collapsible preview */}
            <details className="rounded-lg border border-border/70 bg-background/50 px-3 py-2">
              <summary className="cursor-pointer text-xs text-muted-foreground">
                Preview lines {assetInfo.startLine}–{assetInfo.endLine} of {assetInfo.totalLines}
              </summary>
              <pre className="mt-2 max-h-44 overflow-auto font-mono text-[11px] leading-4.5 text-foreground/90">
                {assetInfo.content}
              </pre>
            </details>

            {/* Find / Replace Edit Pairs */}
            <form onSubmit={handleApply} className="space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold tracking-wider text-muted-foreground uppercase">
                  Find &amp; Replace Edits ({rows.length})
                </span>
                <Button type="button" size="xs" variant="outline" onClick={addRow}>
                  <Plus className="size-3" />
                  Add Edit
                </Button>
              </div>

              <div className="space-y-3">
                {rows.map((row, idx) => (
                  <div
                    key={idx}
                    className="space-y-2 rounded-lg border border-border/80 bg-background/45 p-3"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11px] font-medium text-muted-foreground">
                        Edit #{idx + 1}
                      </span>
                      <div className="flex items-center gap-3">
                        <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
                          <input
                            type="checkbox"
                            checked={row.replaceAll}
                            onChange={(e) => updateRow(idx, { replaceAll: e.target.checked })}
                            className="accent-primary"
                          />
                          Replace all occurrences
                        </label>
                        {rows.length > 1 && (
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            onClick={() => removeRow(idx)}
                          >
                            <Trash2 className="size-3" />
                          </Button>
                        )}
                      </div>
                    </div>

                    <div className="grid gap-2 sm:grid-cols-2">
                      <div className="space-y-1">
                        <label className="text-[11px] text-muted-foreground">Find (exact)</label>
                        <Textarea
                          value={row.target}
                          onChange={(e) => updateRow(idx, { target: e.target.value })}
                          placeholder="Exact text to replace…"
                          rows={3}
                          className="min-h-20"
                          required
                        />
                      </div>
                      <div className="space-y-1">
                        <label className="text-[11px] text-muted-foreground">Replace with</label>
                        <Textarea
                          value={row.replacement}
                          onChange={(e) => updateRow(idx, { replacement: e.target.value })}
                          placeholder="Replacement text (empty to delete)…"
                          rows={3}
                          className="min-h-20"
                        />
                      </div>
                    </div>
                  </div>
                ))}
              </div>

              {applyError && <Alert variant="destructive">{applyError}</Alert>}

              <DialogFooter>
                <DialogClose
                  render={<Button type="button" variant="outline" disabled={applying} />}
                >
                  Cancel
                </DialogClose>
                <Button type="submit" disabled={applying}>
                  {applying ? (
                    <>
                      <Loader2 className="size-4 animate-spin" />
                      <span>Applying Edits…</span>
                    </>
                  ) : (
                    <span>Apply Partial Edits</span>
                  )}
                </Button>
              </DialogFooter>
            </form>
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
