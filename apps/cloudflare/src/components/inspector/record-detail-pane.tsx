import { useMemo, useState, type FormEvent } from "react";
import { useParams, useRouter } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import {
  Braces,
  CopyPlus,
  Database,
  ExternalLink,
  ListTree,
  Loader2,
  Save,
  Trash2,
} from "lucide-react";
import { isReservedPath, RESERVED_PAGES_COLLECTION } from "@flamingo/protocol";
import type { CollectionNode } from "@/lib/collection-tree.ts";
import {
  sanitizeRecordDataForDuplicate,
  type InspectorRecordItem,
} from "@/lib/inspector-records.ts";
import { SubcollectionList } from "@/components/collection-navigation";
import { CopyButton } from "@/components/copy-button";
import { CopyableId } from "@/components/copyable-id";
import { FieldInspector } from "@/components/inspector/field-inspector";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { toastManager } from "@/components/ui/toast";
import { createInspectorRecord } from "@/server/inspector-fns.ts";
import { formatJsonEditor, parseJsonSafe, shortId } from "./inspector-types";

function formatTwoSpaceJson(raw: string): string {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

/** Pane 3: Document Inspector (Structured Fields + Subcollections + Metadata) & Live JSON Editor. */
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
  databaseId,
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
  onQuickFilter,
  onDuplicateRecord,
  onSelectRef,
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
  databaseId?: string;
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
  onQuickFilter?: (expr: string) => void;
  onDuplicateRecord?: (record: InspectorRecordItem) => void | Promise<void>;
  onSelectRef?: (refPath: string) => void;
}) {
  const router = useRouter();
  const routeParams = useParams({ strict: false }) as { databaseId?: string };
  const createRecordFn = useServerFn(createInspectorRecord);
  const [duplicating, setDuplicating] = useState(false);

  const resolvedDatabaseId = databaseId ?? routeParams.databaseId;

  const selectedParsedData = useMemo(
    () => (selectedRecord ? parseJsonSafe(selectedRecord.dataJson) : null),
    [selectedRecord],
  );

  const formattedRecordJson = useMemo(
    () => (selectedRecord ? formatTwoSpaceJson(selectedRecord.dataJson) : ""),
    [selectedRecord],
  );

  const copyJsonValue = useMemo(() => {
    if (!selectedRecord) return "";
    if (detailMode === "json" && isDirty) {
      return formatTwoSpaceJson(editJson);
    }
    return formattedRecordJson;
  }, [selectedRecord, detailMode, isDirty, editJson, formattedRecordJson]);

  const canDuplicate =
    selectedRecord !== null &&
    !isReservedPath(selectedRecord.collection) &&
    Boolean(onDuplicateRecord || resolvedDatabaseId);

  async function handleDuplicate() {
    if (!selectedRecord || duplicating) return;
    setDuplicating(true);
    try {
      if (onDuplicateRecord) {
        await onDuplicateRecord(selectedRecord);
        return;
      }
      if (!resolvedDatabaseId) return;
      const sanitized = selectedParsedData
        ? sanitizeRecordDataForDuplicate(selectedParsedData)
        : null;
      const duplicateJson = sanitized
        ? JSON.stringify(sanitized.data, null, 2)
        : formattedRecordJson;
      const clearedFields = sanitized?.clearedFields ?? [];
      const res = await createRecordFn({
        data: {
          databaseId: resolvedDatabaseId,
          collection: selectedRecord.collection,
          dataJson: duplicateJson,
        },
      });
      if (!res.ok) {
        toastManager.add({
          title: "Could not duplicate record",
          description: res.error,
          type: "error",
        });
        return;
      }
      toastManager.add({
        title: `Duplicated to ${res.record.path}`,
        ...(clearedFields.length > 0
          ? { description: `Cleared secret/identity fields: ${clearedFields.join(", ")}` }
          : {}),
        type: "success",
      });
      await router.invalidate();
      onSelectCollection(res.record.collection);
    } catch (err) {
      toastManager.add({
        title: "Could not duplicate record",
        description: err instanceof Error ? err.message : String(err),
        type: "error",
      });
    } finally {
      setDuplicating(false);
    }
  }

  return (
    <section className="flex min-w-0 flex-col bg-card/60">
      {!selectedRecord && selectedDocumentPath ? (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/80 px-4 py-2.5">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <CopyableId
                value={selectedDocumentPath}
                label="document path"
                className="font-semibold text-foreground"
              />
              <Badge variant="outline" className="text-[10px] italic">
                {recordsTruncated ? "not listed" : "no data"}
              </Badge>
            </div>
            <CopyButton
              value={selectedDocumentPath}
              label="Copy Path"
              copiedLabel="Copied"
              aria-label="Copy document path"
            />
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

            <div className="flex flex-wrap items-center gap-1.5">
              <CopyButton
                value={selectedRecord.path}
                label="Copy Path"
                copiedLabel="Copied"
                aria-label="Copy record path"
              />
              <CopyButton
                value={copyJsonValue}
                label="Copy JSON"
                copiedLabel="Copied"
                aria-label="Copy formatted JSON"
              />
              {canDuplicate && (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={duplicating}
                  onClick={() => void handleDuplicate()}
                >
                  {duplicating ? (
                    <>
                      <Loader2 className="size-3 animate-spin" />
                      <span>Duplicating…</span>
                    </>
                  ) : (
                    <>
                      <CopyPlus className="size-3" />
                      <span>Duplicate</span>
                    </>
                  )}
                </Button>
              )}

              <Tabs
                value={detailMode}
                onValueChange={(next) => {
                  if (next === "fields" || next === "json") {
                    onDetailModeChange(next);
                  }
                }}
                className="gap-0"
              >
                <TabsList className="h-7 rounded-md p-0.5">
                  <TabsTrigger value="fields" className="h-6 gap-1 px-2 py-0 text-xs">
                    <ListTree className="size-3" />
                    <span>Fields</span>
                  </TabsTrigger>
                  <TabsTrigger value="json" className="h-6 gap-1 px-2 py-0 text-xs">
                    <Braces className="size-3" />
                    <span>JSON</span>
                    {isDirty && <span className="size-1.5 rounded-full bg-amber-500 dark:bg-amber-400" />}
                  </TabsTrigger>
                </TabsList>
              </Tabs>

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
                <FieldInspector
                  data={selectedParsedData}
                  onQuickFilter={onQuickFilter}
                  onSelectRef={onSelectRef}
                  onSelectCollection={onSelectCollection}
                  onEditAsset={(fieldPath, assetId) =>
                    onEditAsset({
                      record: selectedRecord,
                      field: fieldPath,
                      assetId,
                    })
                  }
                />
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
