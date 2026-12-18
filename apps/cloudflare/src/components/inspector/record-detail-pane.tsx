import { useMemo, type FormEvent } from "react";
import { Braces, Database, ExternalLink, ListTree, Loader2, Save, Trash2 } from "lucide-react";
import { RESERVED_PAGES_COLLECTION } from "@flamingo/protocol";
import type { CollectionNode } from "@/lib/collection-tree.ts";
import type { InspectorRecordItem } from "@/lib/inspector-records.ts";
import { SubcollectionList } from "@/components/collection-navigation";
import { CopyableId } from "@/components/copyable-id";
import { FieldValueRenderer } from "@/components/inspector/record-views";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { formatJsonEditor, parseJsonSafe, shortId } from "./inspector-types";

/** Pane 3: Document Inspector (Fields table + Subcollections + Metadata) & Live JSON Editor. */
export function RecordDetailPane({
  selectedRecord,
  selectedDocumentPath,
  selectedSubcollections,
  recordsCount,
  recordsTruncated,
  siteBaseUrl,
  detailMode,
  editJson,
  isDirty,
  savingEdit,
  editError,
  externalConflictVersion,
  onDetailModeChange,
  onEditJsonChange,
  onEditErrorChange,
  onResetEdit,
  onReloadConflict,
  onSaveEdit,
  onRequestDelete,
  onSelectCollection,
  onAddSubcollection,
  onEditAsset,
}: {
  selectedRecord: InspectorRecordItem | null;
  selectedDocumentPath: string | null;
  selectedSubcollections: readonly CollectionNode[];
  recordsCount: number;
  recordsTruncated: boolean;
  siteBaseUrl: string;
  detailMode: "fields" | "json";
  editJson: string;
  isDirty: boolean;
  savingEdit: boolean;
  editError: string | null;
  externalConflictVersion: number | null;
  onDetailModeChange: (mode: "fields" | "json") => void;
  onEditJsonChange: (json: string) => void;
  onEditErrorChange: (error: string | null) => void;
  onResetEdit: () => void;
  onReloadConflict: () => void;
  onSaveEdit: (e: FormEvent) => void;
  onRequestDelete: (record: InspectorRecordItem) => void;
  onSelectCollection: (collection: string) => void;
  onAddSubcollection: (collectionPrefix: string) => void;
  onEditAsset: (target: { record: InspectorRecordItem; field: string; assetId: string }) => void;
}) {
  const selectedParsedData = useMemo(
    () => (selectedRecord ? parseJsonSafe(selectedRecord.dataJson) : null),
    [selectedRecord],
  );

  return (
    <section className="flex min-w-0 flex-col bg-card/60">
      {!selectedRecord && selectedDocumentPath ? (
        <>
          <div className="flex flex-wrap items-center gap-2 border-b border-border/80 px-4 py-2.5">
            <CopyableId
              value={selectedDocumentPath}
              label="document path"
              className="font-semibold text-foreground"
            />
            <Badge variant="outline" className="text-[10px] italic">
              {recordsTruncated ? "not listed" : "no data"}
            </Badge>
          </div>
          <div className="flex-1 space-y-4 overflow-y-auto p-3.5 sm:p-4">
            <p className="text-xs text-muted-foreground">
              {recordsTruncated
                ? `This document holds subcollections but is not among the first ${recordsCount} records listed, so its data is not shown here.`
                : "No record exists at this path. It only holds subcollections, the way a folder holds files."}
            </p>
            <SubcollectionList
              documentPath={selectedDocumentPath}
              subcollections={selectedSubcollections}
              onOpen={onSelectCollection}
              onAdd={onAddSubcollection}
            />
          </div>
        </>
      ) : !selectedRecord ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 p-8 text-center text-sm text-muted-foreground">
          <Database className="size-7 opacity-40" />
          <div>Select a document to inspect its fields and JSON</div>
        </div>
      ) : (
        <>
          {/* Document Header Bar */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/80 px-4 py-2.5">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <CopyableId
                value={selectedRecord.path}
                label="record path"
                className="font-semibold text-foreground"
              />
              <Badge variant="secondary" className="font-mono text-[10px]">
                v{selectedRecord.version}
              </Badge>
              {selectedRecord.collection === RESERVED_PAGES_COLLECTION && selectedRecord.route && (
                <Button
                  size="xs"
                  variant="outline"
                  render={
                    <a
                      href={`${siteBaseUrl}${selectedRecord.route.startsWith("/") ? selectedRecord.route : `/${selectedRecord.route}`}`}
                      target="_blank"
                      rel="noreferrer"
                    />
                  }
                >
                  <ExternalLink className="size-3" />
                  <span>Preview {selectedRecord.route}</span>
                </Button>
              )}
            </div>

            <div className="flex items-center gap-1.5">
              <div className="inline-flex rounded-md border border-border bg-background/70 p-0.5">
                <button
                  type="button"
                  onClick={() => onDetailModeChange("fields")}
                  className={`inline-flex items-center gap-1 rounded px-2 py-1 text-xs font-medium transition-colors ${
                    detailMode === "fields"
                      ? "bg-primary/15 text-primary dark:text-pink-100"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  <ListTree className="size-3" />
                  Fields
                </button>
                <button
                  type="button"
                  onClick={() => onDetailModeChange("json")}
                  className={`inline-flex items-center gap-1 rounded px-2 py-1 text-xs font-medium transition-colors ${
                    detailMode === "json"
                      ? "bg-primary/15 text-primary dark:text-pink-100"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  <Braces className="size-3" />
                  Edit JSON
                  {isDirty && <span className="size-1.5 rounded-full bg-amber-400" />}
                </button>
              </div>

              <Button
                size="xs"
                variant="destructive"
                onClick={() => onRequestDelete(selectedRecord)}
              >
                <Trash2 className="size-3" />
                <span>Delete</span>
              </Button>
            </div>
          </div>

          {/* Document Body */}
          {detailMode === "fields" ? (
            <div className="flex-1 space-y-4 overflow-y-auto p-3.5 sm:p-4">
              {selectedParsedData ? (
                <div className="overflow-x-auto rounded-lg border border-border/80 bg-background/50">
                  <table className="w-full text-xs">
                    <thead>
                      <tr className="border-b border-border/80 bg-background/80 text-left text-[11px] text-muted-foreground uppercase">
                        <th className="w-28 px-3 py-2 font-medium sm:w-44">Field</th>
                        <th className="px-3 py-2 font-medium">Value</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border/60">
                      {Object.entries(selectedParsedData).map(([field, value]) => (
                        <tr key={field} className="align-top hover:bg-muted/25">
                          <td className="px-3 py-2.5 font-mono font-medium break-words text-primary dark:text-pink-200">
                            {field}
                          </td>
                          <td className="min-w-0 px-3 py-2.5">
                            <FieldValueRenderer
                              value={value}
                              fieldPath={field}
                              onEditAsset={(fieldPath, assetId) =>
                                onEditAsset({
                                  record: selectedRecord,
                                  field: fieldPath,
                                  assetId,
                                })
                              }
                            />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <pre className="overflow-x-auto rounded-lg border border-border bg-background/70 p-3 font-mono text-xs">
                  {selectedRecord.dataJson}
                </pre>
              )}

              <SubcollectionList
                documentPath={selectedRecord.path}
                subcollections={selectedSubcollections}
                onOpen={onSelectCollection}
                onAdd={onAddSubcollection}
              />

              {/* Compact Document Metadata Footer */}
              <div className="grid gap-2 rounded-lg border border-border/70 bg-background/40 p-3 text-xs text-muted-foreground sm:grid-cols-2">
                <div>
                  Created:{" "}
                  <code className="font-mono text-foreground">
                    {selectedRecord.createdAt.slice(0, 19).replace("T", " ")} UTC
                  </code>
                </div>
                <div>
                  Updated:{" "}
                  <code className="font-mono text-foreground">
                    {selectedRecord.updatedAt.slice(0, 19).replace("T", " ")} UTC
                  </code>
                </div>
                {selectedRecord.createdByLabel && (
                  <div className="truncate" title={selectedRecord.createdByLabel}>
                    Created by:{" "}
                    <code className="font-mono text-foreground">
                      {shortId(selectedRecord.createdByLabel, 26)}
                    </code>
                  </div>
                )}
                {selectedRecord.updatedByLabel && (
                  <div className="truncate" title={selectedRecord.updatedByLabel}>
                    Updated by:{" "}
                    <code className="font-mono text-foreground">
                      {shortId(selectedRecord.updatedByLabel, 26)}
                    </code>
                  </div>
                )}
              </div>
            </div>
          ) : (
            <form onSubmit={onSaveEdit} className="flex flex-1 flex-col gap-3 p-4">
              {externalConflictVersion !== null && (
                <Alert>
                  <div className="text-xs">
                    Updated externally to <strong>v{externalConflictVersion}</strong> while you were
                    editing.
                  </div>
                  <Button type="button" size="xs" variant="outline" onClick={onReloadConflict}>
                    Reload v{externalConflictVersion}
                  </Button>
                </Alert>
              )}
              <Textarea
                value={editJson}
                onChange={(e) => onEditJsonChange(e.target.value)}
                className="min-h-[380px] flex-1 resize-y"
              />
              {editError && <Alert variant="destructive">{editError}</Alert>}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() =>
                      formatJsonEditor(editJson, onEditJsonChange, (m) =>
                        onEditErrorChange(m || null),
                      )
                    }
                  >
                    Format JSON
                  </Button>
                  {isDirty && (
                    <Button type="button" size="sm" variant="ghost" onClick={onResetEdit}>
                      Reset
                    </Button>
                  )}
                </div>
                <Button type="submit" size="sm" disabled={savingEdit || !isDirty}>
                  {savingEdit ? (
                    <>
                      <Loader2 className="size-3.5 animate-spin" />
                      <span>Saving…</span>
                    </>
                  ) : (
                    <>
                      <Save className="size-3.5" />
                      <span>Save Changes</span>
                    </>
                  )}
                </Button>
              </div>
            </form>
          )}
        </>
      )}
    </section>
  );
}
