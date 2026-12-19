import { lazy, Suspense, useEffect, useRef, useState, type FormEvent } from "react";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import {
  Blocks,
  Copy,
  Database,
  Download,
  FileJson,
  FileSpreadsheet,
  Globe,
  History,
  Layers,
  LayoutTemplate,
  MessageSquare,
  Plus,
  ScrollText,
  ShieldCheck,
  Terminal,
  Upload,
} from "lucide-react";
import { isReservedPath } from "@flamingo/protocol";
import type { FlamingoImpersonation } from "@/bouncer.ts";
import { AssetPartialEditDialog } from "@/components/asset-partial-edit-dialog";
import { AuditLogPanel } from "@/components/audit-log-panel";
import { BindingsPanel } from "@/components/inspector/bindings-panel";
import { CheckpointsPanel, type InspectorCheckpoint } from "@/components/inspector/checkpoints-panel";
import { CommentsPanel } from "@/components/inspector/comments-panel";
import {
  CreateRecordDialog,
  DeleteRecordDialog,
  EditSlugDialog,
  InspectorDeleteDbDialog,
  RollbackCheckpointDialog,
} from "@/components/inspector/inspector-dialogs";
import { InspectorHeader } from "@/components/inspector/inspector-header";
import { INSPECTOR_TABS, OWNER_ONLY_TABS, type InspectorSearch, type InspectorTab } from "@/components/inspector/inspector-types";
import { InternalsPanel } from "@/components/inspector/internals-panel";
import { PagesPanel } from "@/components/inspector/pages-panel";
import { RecordDetailPane } from "@/components/inspector/record-detail-pane";
import { CollectionsPane, RecordsListPane } from "@/components/inspector/records-list-pane";
import { useInspectorRealtime } from "@/components/inspector/use-inspector-realtime";
import { useInspectorRecords } from "@/components/inspector/use-inspector-records";
import { LogsPanel } from "@/components/logs-panel";
import { RulesEditor } from "@/components/rules-editor";
import { TemplateSettings } from "@/components/template-settings";
import { Button } from "@/components/ui/button";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "@/components/ui/menu";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { toastManager } from "@/components/ui/toast";
import type { InspectorRecordItem } from "@/lib/inspector-records.ts";
import {
  buildExportFilename,
  serializeRecordsToCsv,
  serializeRecordsToJson,
} from "@/lib/records-export.ts";
import {
  createInspectorCheckpoint,
  updateInspectorRecord,
  type InspectorOverviewDto,
  type InspectorRecordsPage,
} from "@/server/inspector-fns.ts";

export { INSPECTOR_TABS, type InspectorSearch, type InspectorTab };

const ImportCsvDialog = lazy(() => import("./import-csv-dialog"));

interface DatabaseInspectorProps {
  overview: InspectorOverviewDto;
  impersonating?: FlamingoImpersonation | null;
  initialCollection: string | null;
  initialRecords: InspectorRecordsPage;
  initialRecordsError: string | null;
  activeTab?: InspectorTab;
  isExplicitTabRoute?: boolean;
  collection?: string;
}

export function DatabaseInspector({
  overview,
  impersonating,
  initialCollection,
  initialRecords,
  initialRecordsError,
  activeTab: requestedTab = "records",
  isExplicitTabRoute = false,
  collection,
}: DatabaseInspectorProps) {
  const router = useRouter();
  const navigate = useNavigate();
  const updateRecordFn = useServerFn(updateInspectorRecord);
  const createCheckpointFn = useServerFn(createInspectorCheckpoint);

  const db = overview.database;
  const activeTab: InspectorTab =
    overview.isOwner || !OWNER_ONLY_TABS.has(requestedTab) ? requestedTab : "records";
  const defaultSiteUrl = `/sites/${encodeURIComponent(db.orgId)}/${encodeURIComponent(db.id)}/`;
  const [dbSlug, setDbSlug] = useState<string | null>(db.slug ?? null);
  const [siteUrl, setSiteUrl] = useState<string>(db.siteUrl || defaultSiteUrl);
  const [editSlugOpen, setEditSlugOpen] = useState(false);

  useEffect(() => {
    setDbSlug(db.slug ?? null);
    setSiteUrl(db.siteUrl || defaultSiteUrl);
  }, [db.slug, db.siteUrl, defaultSiteUrl]);

  const cleanSiteRoute = (db.siteRoute ?? "").replace(/^\/+/, "");
  const siteBaseUrl =
    cleanSiteRoute && siteUrl.endsWith(`/${cleanSiteRoute}`)
      ? siteUrl.slice(0, -(cleanSiteRoute.length + 1))
      : siteUrl.replace(/\/+$/, "");

  const [importOpen, setImportOpen] = useState(false);
  const [detailMode, setDetailMode] = useState<"fields" | "json">("fields");

  const [deleteDbOpen, setDeleteDbOpen] = useState(false);
  const [deletingDb, setDeletingDb] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [createInitialCollection, setCreateInitialCollection] = useState(initialCollection ?? "items");
  const [savingNew, setSavingNew] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<InspectorRecordItem | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [assetEditTarget, setAssetEditTarget] = useState<{
    record: InspectorRecordItem;
    field: string;
    assetId: string;
  } | null>(null);

  const [editDraft, setEditDraft] = useState<{ path: string; json: string } | null>(null);
  const [savingEdit, setSavingEdit] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);
  const [externalConflictVersion, setExternalConflictVersion] = useState<number | null>(null);

  const [checkpoints, setCheckpoints] = useState<InspectorCheckpoint[]>(overview.checkpoints ?? []);
  const [checkpointLabel, setCheckpointLabel] = useState("");
  const [creatingCheckpoint, setCreatingCheckpoint] = useState(false);
  const [rollbackTarget, setRollbackTarget] = useState<InspectorCheckpoint | null>(null);
  const [openCommentCount, setOpenCommentCount] = useState<number>(overview.openCommentCount ?? 0);

  useEffect(() => { setCheckpoints(overview.checkpoints ?? []); }, [overview.checkpoints]);
  useEffect(() => { setOpenCommentCount(overview.openCommentCount ?? 0); }, [overview.openCommentCount]);

  const recordsState = useInspectorRecords({
    databaseId: db.id,
    collections: overview.collections,
    initialCollection,
    initialRecords,
    initialRecordsError,
    activeTab,
    isExplicitTabRoute,
    urlCollection: collection,
  });

  const { selectedCollection, selectedRecord } = recordsState;
  const editJson =
    selectedRecord && editDraft?.path === selectedRecord.path
      ? editDraft.json
      : (selectedRecord?.dataJson ?? "");
  const setEditJson = (json: string) => {
    if (selectedRecord) setEditDraft({ path: selectedRecord.path, json });
  };
  const isDirty = selectedRecord !== null && editJson !== selectedRecord.dataJson;

  useEffect(() => {
    setEditDraft(null);
    setEditError(null);
    setExternalConflictVersion(null);
  }, [selectedRecord?.path]);

  const { liveStatus, liveSeq, livePresence, flashedPaths, areaVersions, reconnectCount } =
    useInspectorRealtime({
      orgId: db.orgId,
      databaseId: db.id,
      initialSeq: db.seq,
      initialPresence: overview.activePresence,
      selectedCollection,
      onRecordUpsert: (item) => {
        recordsState.upsertRecord(item);
        if (item.path === selectedRecord?.path && isDirty) setExternalConflictVersion(item.version);
      },
      onRecordDelete: (path) => recordsState.removeRecord(path),
    });

  const routerRef = useRef(router);
  routerRef.current = router;
  const reloadActiveCollectionRef = useRef(recordsState.reloadActiveCollection);
  reloadActiveCollectionRef.current = recordsState.reloadActiveCollection;

  const overviewSyncSignal =
    areaVersions.meta +
    areaVersions.records +
    areaVersions.comments +
    areaVersions.checkpoints +
    areaVersions.rules +
    areaVersions.roles;
  const lastOverviewSignalRef = useRef(overviewSyncSignal);
  const overviewSyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (overviewSyncSignal === 0) {
      lastOverviewSignalRef.current = 0;
      return;
    }
    if (overviewSyncSignal === lastOverviewSignalRef.current) return;
    lastOverviewSignalRef.current = overviewSyncSignal;
    if (overviewSyncTimerRef.current) clearTimeout(overviewSyncTimerRef.current);
    overviewSyncTimerRef.current = setTimeout(() => {
      overviewSyncTimerRef.current = null;
      void routerRef.current.invalidate();
    }, 200);
  }, [overviewSyncSignal]);

  const lastReconnectRef = useRef(reconnectCount);
  useEffect(() => {
    if (reconnectCount === 0) {
      lastReconnectRef.current = 0;
      return;
    }
    if (reconnectCount === lastReconnectRef.current) return;
    lastReconnectRef.current = reconnectCount;
    if (overviewSyncTimerRef.current) {
      clearTimeout(overviewSyncTimerRef.current);
      overviewSyncTimerRef.current = null;
    }
    void reloadActiveCollectionRef.current(() => routerRef.current.invalidate());
  }, [reconnectCount]);

  useEffect(() => {
    return () => {
      if (overviewSyncTimerRef.current) {
        clearTimeout(overviewSyncTimerRef.current);
        overviewSyncTimerRef.current = null;
      }
    };
  }, []);

  async function refreshAll() {
    await recordsState.reloadActiveCollection(() => router.invalidate());
  }

  function openCreateDialog(targetCollection = selectedCollection ?? "items") {
    setCreateInitialCollection(targetCollection);
    setCreateOpen(true);
  }

  async function handleSaveInlineEdit(e: FormEvent) {
    e.preventDefault();
    if (!selectedRecord || savingEdit) return;
    setSavingEdit(true);
    setEditError(null);
    try {
      const res = await updateRecordFn({
        data: { databaseId: db.id, path: selectedRecord.path, dataJson: editJson, ifVersion: selectedRecord.version },
      });
      if (!res.ok) { setEditError(res.error); return; }
      recordsState.replaceRecord(res.record);
      setEditDraft(null);
      toastManager.add({ title: `Saved ${res.record.path} (v${res.record.version})`, type: "success" });
      await router.invalidate();
    } finally {
      setSavingEdit(false);
    }
  }

  async function handleCreateCheckpoint(e: FormEvent) {
    e.preventDefault();
    if (creatingCheckpoint) return;
    setCreatingCheckpoint(true);
    try {
      const res = await createCheckpointFn({ data: { databaseId: db.id, label: checkpointLabel.trim() || undefined } });
      if (!res.ok) {
        toastManager.add({ title: "Checkpoint failed", description: res.error, type: "error" });
        return;
      }
      setCheckpoints((prev) => [res.checkpoint, ...prev]);
      setCheckpointLabel("");
      toastManager.add({ title: "Created checkpoint", description: res.checkpoint.checkpointId, type: "success" });
    } finally {
      setCreatingCheckpoint(false);
    }
  }

  const busyBar =
    recordsState.loadingRecords ||
    recordsState.searchingServer ||
    recordsState.loadingMore ||
    savingNew ||
    savingEdit ||
    deleting ||
    deletingDb;

  function handleTabChange(tab: InspectorTab) {
    void navigate({
      to: "/databases/$databaseId/$tab",
      params: { databaseId: db.id, tab },
      search: selectedCollection ? { collection: selectedCollection } : {},
      replace: false,
    });
  }

  function downloadExportFile(content: string, filename: string, mimeType: string) {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = filename;
    anchor.style.display = "none";
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  const hasMoreRecords = Boolean(recordsState.nextCursor);

  function handleExportCsv() {
    const records = recordsState.filteredRecords;
    if (records.length === 0) return;
    const filename = buildExportFilename(selectedCollection ?? "", "csv");
    downloadExportFile(serializeRecordsToCsv(records), filename, "text/csv;charset=utf-8");
    const noun = records.length === 1 ? "record" : "records";
    toastManager.add({
      title: hasMoreRecords
        ? `Exported ${records.length} loaded ${noun} to ${filename} (more exist — click Load more to include additional records)`
        : `Exported ${records.length} ${noun} to ${filename}`,
      type: "success",
    });
  }

  function handleExportJson() {
    const records = recordsState.filteredRecords;
    if (records.length === 0) return;
    const filename = buildExportFilename(selectedCollection ?? "", "json");
    downloadExportFile(serializeRecordsToJson(records), filename, "application/json;charset=utf-8");
    const noun = records.length === 1 ? "record" : "records";
    toastManager.add({
      title: hasMoreRecords
        ? `Exported ${records.length} loaded ${noun} to ${filename} (more exist — click Load more to include additional records)`
        : `Exported ${records.length} ${noun} to ${filename}`,
      type: "success",
    });
  }

  async function handleCopyJson() {
    const records = recordsState.filteredRecords;
    if (records.length === 0) return;
    try {
      await navigator.clipboard.writeText(serializeRecordsToJson(records));
      const noun = records.length === 1 ? "record" : "records";
      toastManager.add({
        title: hasMoreRecords
          ? `Copied ${records.length} loaded ${noun} as JSON (more exist — click Load more to include additional records)`
          : `Copied ${records.length} ${noun} as JSON`,
        type: "success",
      });
    } catch (err) {
      toastManager.add({
        title: "Could not copy JSON",
        description: err instanceof Error ? err.message : "Clipboard access denied",
        type: "error",
      });
    }
  }

  return (
    <div className="flex min-h-screen flex-col">
      {busyBar && <div className="animate-flamingo-progress fixed inset-x-0 top-0 z-50 h-0.5" />}

      <InspectorHeader
        overview={overview}
        impersonating={impersonating}
        siteUrl={siteUrl}
        liveStatus={liveStatus}
        liveSeq={liveSeq}
        livePresence={livePresence}
        onRolesChanged={() => void router.invalidate()}
        onOpenPresence={overview.isOwner ? () => handleTabChange("internals") : undefined}
        onRequestEditSlug={() => setEditSlugOpen(true)}
        onRequestDeleteDb={() => setDeleteDbOpen(true)}
      />

      <main className="mx-auto flex w-full max-w-[1600px] flex-1 flex-col px-4 py-4 sm:px-5">
        <Tabs
          value={activeTab}
          onValueChange={(next) => handleTabChange(String(next) as InspectorTab)}
          className="flex flex-1 flex-col gap-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <TabsList className="flex-wrap">
              <TabsTrigger value="records"><Database className="size-3.5" />Records</TabsTrigger>
              {overview.isOwner && (
                <>
                  <TabsTrigger value="pages"><Globe className="size-3.5" />Pages</TabsTrigger>
                  <TabsTrigger value="comments">
                    <MessageSquare className="size-3.5" />
                    <span>Comments</span>
                    {openCommentCount > 0 && (
                      <span
                        aria-label={`${openCommentCount} open ${openCommentCount === 1 ? "comment" : "comments"}`}
                        className="inline-flex min-w-4.5 items-center justify-center rounded-full border border-primary/25 bg-primary/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold leading-none text-primary tabular-nums dark:text-pink-100"
                      >
                        {openCommentCount}
                      </span>
                    )}
                  </TabsTrigger>
                  <TabsTrigger value="rules"><ShieldCheck className="size-3.5" />Security Rules</TabsTrigger>
                  <TabsTrigger value="bindings"><Blocks className="size-3.5" />Bindings</TabsTrigger>
                  <TabsTrigger value="checkpoints"><History className="size-3.5" />Checkpoints ({checkpoints.length})</TabsTrigger>
                  <TabsTrigger value="internals"><Layers className="size-3.5" />Assets, Roles &amp; Indexes</TabsTrigger>
                  <TabsTrigger value="template"><LayoutTemplate className="size-3.5" />Template</TabsTrigger>
                  <TabsTrigger value="logs"><Terminal className="size-3.5" />Logs</TabsTrigger>
                </>
              )}
              <TabsTrigger value="audit"><ScrollText className="size-3.5" />Audit Log</TabsTrigger>
            </TabsList>

            <div className="flex items-center gap-2">
              {activeTab === "records" && (
                <>
                  <Button variant="outline" size="sm" onClick={() => setImportOpen(true)}>
                    <Upload /> Import CSV
                  </Button>
                  <Menu>
                    <MenuTrigger
                      render={
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={recordsState.filteredRecords.length === 0}
                        />
                      }
                    >
                      <Download className="size-3.5" />
                      <span>
                        {recordsState.filteredRecords.length > 0
                          ? hasMoreRecords
                            ? `Export loaded (${recordsState.filteredRecords.length})`
                            : `Export (${recordsState.filteredRecords.length})`
                          : "Export"}
                      </span>
                    </MenuTrigger>
                    <MenuContent align="end">
                      <MenuItem onClick={handleExportCsv}>
                        <FileSpreadsheet className="size-3.5" />
                        <span>Export CSV (.csv)</span>
                      </MenuItem>
                      <MenuItem onClick={handleExportJson}>
                        <FileJson className="size-3.5" />
                        <span>Export JSON (.json)</span>
                      </MenuItem>
                      <MenuItem onClick={() => void handleCopyJson()}>
                        <Copy className="size-3.5" />
                        <span>Copy JSON</span>
                      </MenuItem>
                    </MenuContent>
                  </Menu>
                </>
              )}
              <Button size="sm" onClick={() => openCreateDialog()}>
                <Plus className="size-3.5" />
                <span>New Record</span>
              </Button>
            </div>
          </div>

          <TabsContent value="records" className="flex flex-1 flex-col">
            <div className="grid flex-1 overflow-hidden rounded-xl border border-border bg-card/90 shadow-sm lg:min-h-[calc(100vh-170px)] lg:grid-cols-[220px_320px_1fr]">
              <CollectionsPane
                roots={recordsState.collectionIndex.roots}
                selectedCollection={selectedCollection}
                onSelectCollection={(col) => void recordsState.selectCollection(col)}
                onCreateRecord={() => openCreateDialog()}
              />
              <RecordsListPane
                databaseId={db.id}
                selectedCollection={selectedCollection}
                records={recordsState.records}
                filteredRecords={recordsState.filteredRecords}
                dataLessDocumentIds={recordsState.dataLessDocumentIds}
                filteredDataLessIds={recordsState.filteredDataLessIds}
                subcollectionCounts={recordsState.subcollectionCounts}
                recordsTruncated={recordsState.recordsTruncated}
                nextCursor={recordsState.nextCursor}
                queryExplain={recordsState.queryExplain}
                loadingRecords={recordsState.loadingRecords}
                loadingMore={recordsState.loadingMore}
                recordsError={recordsState.recordsError}
                searchQuery={recordsState.searchQuery}
                searchingServer={recordsState.searchingServer}
                activeServerSearch={recordsState.activeServerSearch}
                selectedDocumentPath={recordsState.selectedDocumentPath}
                flashedPaths={flashedPaths}
                onSelectCollection={(col, doc) => void recordsState.selectCollection(col, doc)}
                onSearchQueryChange={recordsState.setSearchQuery}
                onApplySavedQuery={(col, query) => {
                  if (col === selectedCollection) {
                    recordsState.setSearchQuery(query);
                  } else {
                    void recordsState.selectCollection(col, undefined, query);
                  }
                }}
                onSelectPath={recordsState.setSelectedPath}
                onLoadMore={() => void recordsState.handleLoadMore()}
              />
              <RecordDetailPane
                selectedRecord={selectedRecord}
                selectedDocumentPath={recordsState.selectedDocumentPath}
                selectedSubcollections={recordsState.selectedSubcollections}
                recordsCount={recordsState.records.length}
                recordsTruncated={recordsState.recordsTruncated}
                siteBaseUrl={siteBaseUrl}
                detailMode={detailMode}
                editJson={editJson}
                isDirty={isDirty}
                savingEdit={savingEdit}
                editError={editError}
                externalConflictVersion={externalConflictVersion}
                onDetailModeChange={setDetailMode}
                onEditJsonChange={setEditJson}
                onEditErrorChange={setEditError}
                onResetEdit={() => { setEditDraft(null); setEditError(null); }}
                onReloadConflict={() => { setEditDraft(null); setExternalConflictVersion(null); setEditError(null); }}
                onSaveEdit={handleSaveInlineEdit}
                onRequestDelete={setDeleteTarget}
                onSelectCollection={(col) => void recordsState.selectCollection(col)}
                onAddSubcollection={openCreateDialog}
                onEditAsset={setAssetEditTarget}
                onQuickFilter={recordsState.setSearchQuery}
              />
            </div>
          </TabsContent>

          {overview.isOwner && (
            <TabsContent value="pages">
              <PagesPanel
                databaseId={db.id}
                databaseName={db.name}
                orgId={db.orgId}
                orgSlug={overview.orgSlug}
                databaseSlug={dbSlug}
                siteSubdomainBase={overview.siteSubdomainBase}
                origin={overview.origin}
                sessionId={overview.sessionId}
                liveVersion={areaVersions.pages + reconnectCount}
                onPagesChanged={() => void router.invalidate()}
              />
            </TabsContent>
          )}

          {overview.isOwner && (
            <TabsContent value="comments">
              <CommentsPanel
                databaseId={db.id}
                sessionId={overview.sessionId}
                liveVersion={areaVersions.comments + reconnectCount}
                onOpenCountChange={setOpenCommentCount}
              />
            </TabsContent>
          )}

          {overview.rules && (
            <TabsContent value="rules">
              <RulesEditor databaseId={db.id} initialRules={overview.rules} onPublished={() => router.invalidate()} />
            </TabsContent>
          )}

          {overview.isOwner && (
            <TabsContent value="bindings">
              <BindingsPanel
                databaseId={overview.database.id}
                liveVersion={areaVersions.bindings + reconnectCount}
                schedulesLiveVersion={areaVersions.schedules + reconnectCount}
              />
            </TabsContent>
          )}

          {overview.template !== undefined && (
            <TabsContent value="template">
              <TemplateSettings databaseId={db.id} databaseName={db.name} totalRecords={overview.totalRecords} initialTemplate={overview.template} />
            </TabsContent>
          )}

          {overview.isOwner && (
            <TabsContent value="checkpoints">
              <CheckpointsPanel
                checkpoints={checkpoints}
                checkpointLabel={checkpointLabel}
                creating={creatingCheckpoint}
                onLabelChange={setCheckpointLabel}
                onCreate={handleCreateCheckpoint}
                onRequestRollback={setRollbackTarget}
              />
            </TabsContent>
          )}

          {overview.isOwner && (
            <TabsContent value="internals">
              <InternalsPanel overview={overview} livePresence={livePresence} siteBaseUrl={siteBaseUrl} onRolesChanged={() => void router.invalidate()} />
            </TabsContent>
          )}

          {overview.isOwner && (
            <TabsContent value="logs">
              <LogsPanel databaseId={overview.database.id} />
            </TabsContent>
          )}

          <TabsContent value="audit">
            <AuditLogPanel
              scope="database"
              databaseId={overview.database.id}
              liveVersion={areaVersions.audit + reconnectCount}
            />
          </TabsContent>
        </Tabs>
      </main>

      {importOpen && (
        <Suspense fallback={null}>
          <ImportCsvDialog
            databaseId={db.id}
            initialCollection={selectedCollection && !isReservedPath(selectedCollection) ? selectedCollection : ""}
            close={() => setImportOpen(false)}
            onImported={async (importedCollection, count) => {
              setImportOpen(false);
              toastManager.add({ title: `Imported ${count} records into ${importedCollection}`, type: "success" });
              await router.invalidate();
              await recordsState.selectCollection(importedCollection);
            }}
          />
        </Suspense>
      )}
      <CreateRecordDialog
        open={createOpen} databaseId={db.id} initialCollection={createInitialCollection}
        onOpenChange={setCreateOpen} onBusyChange={setSavingNew}
        onCreated={async (record) => { await router.invalidate(); await recordsState.selectCollection(record.collection, record.path); }}
      />
      <DeleteRecordDialog
        databaseId={db.id} target={deleteTarget} onClose={() => setDeleteTarget(null)} onBusyChange={setDeleting}
        onDeleted={async (path) => { recordsState.removeRecord(path); await router.invalidate(); }}
      />
      {assetEditTarget && (
        <AssetPartialEditDialog
          open={true} onOpenChange={(open) => { if (!open) setAssetEditTarget(null); }}
          databaseId={db.id} record={assetEditTarget.record} field={assetEditTarget.field} assetId={assetEditTarget.assetId}
          onApplied={(updated) => { recordsState.replaceRecord(updated); setEditDraft(null); void router.invalidate(); }}
        />
      )}
      <RollbackCheckpointDialog databaseId={db.id} databaseName={db.name} target={rollbackTarget} onClose={() => setRollbackTarget(null)} onRolledBack={refreshAll} />
      <EditSlugDialog
        open={editSlugOpen} databaseId={db.id} databaseName={db.name} orgId={db.orgId} orgSlug={overview.orgSlug}
        siteSubdomainBase={overview.siteSubdomainBase} origin={overview.origin} currentSlug={dbSlug} siteRoute={db.siteRoute}
        sessionId={overview.sessionId} onOpenChange={setEditSlugOpen}
        onSaved={(updated) => { setDbSlug(updated.slug); if (updated.siteUrl) setSiteUrl(updated.siteUrl); void router.invalidate(); }}
      />
      <InspectorDeleteDbDialog
        open={deleteDbOpen} databaseId={db.id} databaseName={db.name} sessionId={overview.sessionId}
        onClose={() => setDeleteDbOpen(false)} onBusyChange={setDeletingDb} onDeleted={() => void navigate({ to: "/" })}
      />
    </div>
  );
}
