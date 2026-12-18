import { lazy, Suspense, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Link, useNavigate, useRouter } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import {
  ArrowLeft,
  Bell,
  BellOff,
  Braces,
  Clock,
  Database,
  ExternalLink,
  FileEdit,
  FolderOpen,
  Globe,
  HardDrive,
  History,
  KeyRound,
  LayoutTemplate,
  Layers,
  ListTree,
  Loader2,
  MessageSquare,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  ScrollText,
  Search,
  ShieldCheck,
  Star,
  Terminal,
  Trash2,
  Upload,
  Users,
} from "lucide-react";
import {
  RESERVED_PAGES_COLLECTION,
  isReservedPath,
  type LiveQueryServerFrame,
  type PresenceViewer,
} from "@flamingo/protocol";
import type { FlamingoImpersonation } from "@/bouncer.ts";
import { ImpersonationBanner } from "@/components/console-header";
import { RulesEditor } from "@/components/rules-editor";
import { TemplateSettings } from "@/components/template-settings";
import {
  createInspectorCheckpoint,
  createInspectorRecord,
  deleteInspectorRecord,
  listCollectionRecords,
  rollbackInspectorCheckpoint,
  installInspectorExtension,
  removeInspectorExtension,
  updateInspectorRecord,
  type InspectorOverviewDto,
  type InspectorRecordsPage,
} from "@/server/inspector-fns.ts";
import { toInspectorRecordItem, type InspectorRecordItem } from "@/lib/inspector-records.ts";
import { buildCollectionIndex, documentLeadingTo } from "@/lib/collection-tree.ts";
import {
  CollectionBreadcrumbs,
  CollectionSidebar,
  SubcollectionList,
} from "@/components/collection-navigation";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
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
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { toastManager } from "@/components/ui/toast";
import { CopyableId } from "@/components/copyable-id";
import { AssetPartialEditDialog } from "@/components/asset-partial-edit-dialog";
import { AuditLogPanel } from "@/components/audit-log-panel";
import { LogsPanel } from "@/components/logs-panel";

const ImportCsvDialog = lazy(() => import("./import-csv-dialog"));

export const INSPECTOR_TABS = [
  "records",
  "rules",
  "checkpoints",
  "internals",
  "template",
  "logs",
  "audit",
] as const;
export type InspectorTab = (typeof INSPECTOR_TABS)[number];

export interface InspectorSearch {
  tab?: InspectorTab;
  collection?: string;
}

const OWNER_ONLY_TABS = new Set<InspectorTab>(["rules", "checkpoints", "internals", "template", "logs"]);

interface DatabaseInspectorProps {
  overview: InspectorOverviewDto;
  impersonating?: FlamingoImpersonation | null;
  initialCollection: string | null;
  initialRecords: InspectorRecordsPage;
  initialRecordsError: string | null;
  search?: InspectorSearch;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function shortId(val: string, max = 18): string {
  return val.length > max ? `${val.slice(0, max)}…` : val;
}

function parseJsonSafe(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function DatabaseInspector({
  overview,
  impersonating,
  initialCollection,
  initialRecords,
  initialRecordsError,
  search = {},
}: DatabaseInspectorProps) {
  const router = useRouter();
  const navigate = useNavigate();
  const listRecordsFn = useServerFn(listCollectionRecords);
  const createRecordFn = useServerFn(createInspectorRecord);
  const updateRecordFn = useServerFn(updateInspectorRecord);
  const deleteRecordFn = useServerFn(deleteInspectorRecord);
  const createCheckpointFn = useServerFn(createInspectorCheckpoint);
  const rollbackCheckpointFn = useServerFn(rollbackInspectorCheckpoint);
  const installExtensionFn = useServerFn(installInspectorExtension);
  const removeExtensionFn = useServerFn(removeInspectorExtension);

  const db = overview.database;
  const activeTab: InspectorTab =
    search.tab && (overview.isOwner || !OWNER_ONLY_TABS.has(search.tab))
      ? search.tab
      : "records";
  const siteBaseUrl = `/sites/${encodeURIComponent(db.orgId)}/${encodeURIComponent(db.id)}`;
  const [extensionsDialogOpen, setExtensionsDialogOpen] = useState(false);
  const [installedExtensions, setInstalledExtensions] = useState(overview.extensions ?? []);
  const [extensionSourceUrl, setExtensionSourceUrl] = useState("");
  const [extensionBusy, setExtensionBusy] = useState(false);
  const [extensionError, setExtensionError] = useState<string | null>(null);

  const [importOpen, setImportOpen] = useState(false);
  const [selectedCollection, setSelectedCollection] = useState<string | null>(initialCollection);
  const [records, setRecords] = useState<InspectorRecordItem[]>(initialRecords.records);
  // Whether the selected collection has more records than the inspector lists.
  const [recordsTruncated, setRecordsTruncated] = useState(initialRecords.truncated);
  // Why the selected collection could not be listed (e.g. SCAN_LIMIT_EXCEEDED: message and hint).
  const [recordsError, setRecordsError] = useState<string | null>(initialRecordsError);
  // The selected document: a listed record, or a document that only holds subcollections.
  const [selectedPath, setSelectedPath] = useState<string | null>(initialRecords.records[0]?.path ?? null);
  const [detailMode, setDetailMode] = useState<"fields" | "json">("fields");
  const [loadingRecords, setLoadingRecords] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [starred, setStarred] = useState(overview.workspace.starred);
  const [togglingStar, setTogglingStar] = useState(false);
  const [muted, setMuted] = useState(overview.workspace.muted);
  const [togglingMute, setTogglingMute] = useState(false);

  async function handleToggleStar() {
    if (togglingStar) return;
    const next = !starred;
    setTogglingStar(true);
    setStarred(next);
    try {
      const res = await fetch(`/api/console/databases/${encodeURIComponent(db.id)}/star`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ starred: next }),
      });
      if (!res.ok) {
        setStarred(!next);
        toastManager.add({ title: "Could not update star", type: "error" });
      }
    } catch {
      setStarred(!next);
      toastManager.add({ title: "Network error", type: "error" });
    } finally {
      setTogglingStar(false);
    }
  }

  async function handleToggleMute() {
    if (togglingMute) return;
    const next = !muted;
    setTogglingMute(true);
    setMuted(next);
    try {
      const res = await fetch(`/api/console/databases/${encodeURIComponent(db.id)}/mute`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ muted: next }),
      });
      if (!res.ok) {
        setMuted(!next);
        toastManager.add({ title: "Could not update inbox alert preference", type: "error" });
        return;
      }
      toastManager.add({
        title: next
          ? `Muted inbox alerts for "${db.name}"`
          : `Unmuted inbox alerts for "${db.name}"`,
        type: "success",
      });
    } catch {
      setMuted(!next);
      toastManager.add({ title: "Network error", type: "error" });
    } finally {
      setTogglingMute(false);
    }
  }

  // Unsaved JSON edit, tied to the record it edits so it never carries over to another record.
  const [editDraft, setEditDraft] = useState<{ path: string; json: string } | null>(null);
  const [savingEdit, setSavingEdit] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);

  // Create Record Dialog
  const [createOpen, setCreateOpen] = useState(false);
  const [newCollection, setNewCollection] = useState(initialCollection ?? "items");
  const [newId, setNewId] = useState("");
  const [newDataJson, setNewDataJson] = useState('{\n  "title": "Hello Flamingo"\n}');
  const [savingNew, setSavingNew] = useState(false);
  const [newError, setNewError] = useState<string | null>(null);

  // Delete Record Dialog
  const [deleteTarget, setDeleteTarget] = useState<InspectorRecordItem | null>(null);
  const [deleting, setDeleting] = useState(false);

  // Asset Partial Edit (Find/Replace) Dialog
  const [assetEditTarget, setAssetEditTarget] = useState<{
    record: InspectorRecordItem;
    field: string;
    assetId: string;
  } | null>(null);

  // Checkpoints (PITR)
  const [checkpoints, setCheckpoints] = useState(overview.checkpoints ?? []);
  const [checkpointLabel, setCheckpointLabel] = useState("");
  const [creatingCheckpoint, setCreatingCheckpoint] = useState(false);
  const [rollbackTarget, setRollbackTarget] = useState<
    NonNullable<InspectorOverviewDto["checkpoints"]>[number] | null
  >(null);
  const [rollingBack, setRollingBack] = useState(false);

  // Live Realtime WebSocket Streaming state
  const [liveStatus, setLiveStatus] = useState<"connecting" | "live" | "reconnecting">("connecting");
  const [liveSeq, setLiveSeq] = useState(db.seq);
  const [livePresence, setLivePresence] = useState<PresenceViewer[]>(overview.activePresence);
  const [flashedPaths, setFlashedPaths] = useState<Map<string, "create" | "update">>(() => new Map());
  const [externalConflictVersion, setExternalConflictVersion] = useState<number | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const selectedCollectionRef = useRef<string | null>(selectedCollection);
  const selectedPathRef = useRef<string | null>(selectedPath);
  const isDirtyRef = useRef(false);

  useEffect(() => {
    setLiveSeq((prev) => Math.max(prev, db.seq));
  }, [db.seq]);

  // Keep checkpoints and installed extensions synced when loader data refreshes (e.g. after Refresh or Rollback).
  useEffect(() => {
    setCheckpoints(overview.checkpoints ?? []);
  }, [overview.checkpoints]);

  useEffect(() => {
    setInstalledExtensions(overview.extensions ?? []);
  }, [overview.extensions]);

  const collectionIndex = useMemo(
    () => buildCollectionIndex(overview.collections),
    [overview.collections],
  );

  // Documents in the selected collection that hold subcollections but are not among the listed
  // records: they have no data of their own (or lie beyond the listed page when truncated).
  const dataLessDocumentIds = useMemo(() => {
    if (!selectedCollection) return [];
    const listed = new Set(records.map((r) => r.id));
    return collectionIndex
      .documentsWithSubcollections(selectedCollection)
      .filter((id) => !listed.has(id));
  }, [collectionIndex, selectedCollection, records]);

  const subcollectionCounts = useMemo(() => {
    const counts = new Map<string, number>();
    if (!selectedCollection) return counts;
    for (const id of collectionIndex.documentsWithSubcollections(selectedCollection)) {
      counts.set(id, collectionIndex.subcollections(`${selectedCollection}/${id}`).length);
    }
    return counts;
  }, [collectionIndex, selectedCollection]);

  const normalizedSearch = searchQuery.trim().toLowerCase();
  const filteredRecords = useMemo(() => {
    if (!normalizedSearch) return records;
    return records.filter(
      (r) =>
        r.id.toLowerCase().includes(normalizedSearch) ||
        r.path.toLowerCase().includes(normalizedSearch) ||
        r.preview.toLowerCase().includes(normalizedSearch) ||
        r.dataJson.toLowerCase().includes(normalizedSearch),
    );
  }, [records, normalizedSearch]);
  const filteredDataLessIds = useMemo(
    () =>
      normalizedSearch
        ? dataLessDocumentIds.filter((id) => id.toLowerCase().includes(normalizedSearch))
        : dataLessDocumentIds,
    [dataLessDocumentIds, normalizedSearch],
  );

  // Keep an explicit selection while it still names a document here; otherwise select the first.
  const selectedDocumentPath = useMemo(() => {
    const isDataLess = (path: string) =>
      selectedCollection !== null &&
      dataLessDocumentIds.some((id) => `${selectedCollection}/${id}` === path);
    if (selectedPath && (records.some((r) => r.path === selectedPath) || isDataLess(selectedPath))) {
      return selectedPath;
    }
    if (filteredRecords[0]) return filteredRecords[0].path;
    return selectedCollection && filteredDataLessIds[0]
      ? `${selectedCollection}/${filteredDataLessIds[0]}`
      : null;
  }, [selectedPath, selectedCollection, records, dataLessDocumentIds, filteredRecords, filteredDataLessIds]);

  const selectedRecord = useMemo(
    () => records.find((r) => r.path === selectedDocumentPath) ?? null,
    [records, selectedDocumentPath],
  );
  const selectedSubcollections = useMemo(
    () => (selectedDocumentPath ? collectionIndex.subcollections(selectedDocumentPath) : []),
    [collectionIndex, selectedDocumentPath],
  );

  const selectedParsedData = useMemo(
    () => (selectedRecord ? parseJsonSafe(selectedRecord.dataJson) : null),
    [selectedRecord],
  );

  const editJson =
    selectedRecord && editDraft?.path === selectedRecord.path
      ? editDraft.json
      : (selectedRecord?.dataJson ?? "");
  const setEditJson = (json: string) => {
    if (selectedRecord) setEditDraft({ path: selectedRecord.path, json });
  };
  const isDirty = selectedRecord !== null && editJson !== selectedRecord.dataJson;

  selectedCollectionRef.current = selectedCollection;
  selectedPathRef.current = selectedRecord?.path ?? null;
  isDirtyRef.current = isDirty;

  // Selecting another record discards the previous record's draft and its editor messages.
  useEffect(() => {
    setEditDraft(null);
    setEditError(null);
    setExternalConflictVersion(null);
  }, [selectedRecord?.path]);

  // Connect to DatabaseDO hibernating WebSocket for live record updates & live presence
  useEffect(() => {
    if (typeof window === "undefined") return;
    let closed = false;
    let pingTimer: ReturnType<typeof setInterval> | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let backoffMs = 1000;

    const wsProto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const wsUrl = `${wsProto}//${window.location.host}/v1/orgs/${encodeURIComponent(db.orgId)}/dbs/${encodeURIComponent(db.id)}/realtime`;

    const flashTimers = new Map<string, ReturnType<typeof setTimeout>>();

    const flashPath = (path: string, kind: "create" | "update") => {
      if (closed) return;
      setFlashedPaths((prev) => {
        const next = new Map(prev);
        next.set(path, kind);
        return next;
      });
      const prevTimer = flashTimers.get(path);
      if (prevTimer) clearTimeout(prevTimer);
      const timer = setTimeout(() => {
        flashTimers.delete(path);
        if (closed) return;
        setFlashedPaths((prev) => {
          if (!prev.has(path)) return prev;
          const next = new Map(prev);
          next.delete(path);
          return next;
        });
      }, 2400);
      flashTimers.set(path, timer);
    };

    const sendSubscribe = (ws: WebSocket, collection: string | null) => {
      if (!collection || ws.readyState !== WebSocket.OPEN) return;
      ws.send(
        JSON.stringify({
          op: "subscribe",
          subId: "insp_col",
          collection,
          collectionGroup: false,
          limit: 100,
          includeInitial: false,
        }),
      );
    };

    const connect = () => {
      if (closed) return;
      setLiveStatus((prev) => (prev === "live" ? "reconnecting" : "connecting"));
      let ws: WebSocket;
      try {
        ws = new WebSocket(wsUrl);
      } catch {
        scheduleReconnect();
        return;
      }
      wsRef.current = ws;

      ws.addEventListener("open", () => {
        if (closed) {
          try {
            ws.close(1000, "unmount");
          } catch {
            // ignore
          }
          return;
        }
        backoffMs = 1000;
        ws.send(JSON.stringify({ op: "presence", page: "/inspector" }));
        sendSubscribe(ws, selectedCollectionRef.current);
        if (pingTimer) clearInterval(pingTimer);
        pingTimer = setInterval(() => {
          if (closed) {
            if (pingTimer) {
              clearInterval(pingTimer);
              pingTimer = null;
            }
            return;
          }
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ op: "ping" }));
          }
        }, 25000);
      });

      ws.addEventListener("message", (ev) => {
        if (closed) return;
        let msg: LiveQueryServerFrame;
        try {
          msg = JSON.parse(String(ev.data)) as LiveQueryServerFrame;
        } catch {
          return;
        }
        if (msg.op === "subscribed") {
          setLiveStatus("live");
        } else if (msg.op === "presence") {
          setLiveStatus("live");
          setLivePresence(msg.viewers);
        } else if (msg.op === "event") {
          setLiveStatus("live");
          setLiveSeq((prev) => Math.max(prev, msg.seq));
          const item = toInspectorRecordItem(msg.record);
          if (item.collection !== selectedCollectionRef.current) return;

          if (msg.event === "delete" || msg.event === "leave") {
            setRecords((prev) => prev.filter((r) => r.path !== item.path));
          } else {
            setRecords((prev) => {
              const exists = prev.some((r) => r.path === item.path);
              return exists
                ? prev.map((r) => (r.path === item.path ? item : r))
                : [item, ...prev];
            });
            flashPath(item.path, msg.event === "create" || msg.event === "enter" ? "create" : "update");
            if (item.path === selectedPathRef.current && isDirtyRef.current) {
              setExternalConflictVersion(item.version);
            }
          }
        }
      });

      ws.addEventListener("close", () => {
        if (pingTimer) {
          clearInterval(pingTimer);
          pingTimer = null;
        }
        if (wsRef.current === ws) wsRef.current = null;
        if (!closed) {
          setLiveStatus("reconnecting");
          scheduleReconnect();
        }
      });
    };

    const scheduleReconnect = () => {
      if (closed || retryTimer) return;
      const delay = backoffMs;
      backoffMs = Math.min(backoffMs * 2, 10000);
      retryTimer = setTimeout(() => {
        retryTimer = null;
        connect();
      }, delay);
    };

    connect();

    return () => {
      closed = true;
      if (pingTimer) {
        clearInterval(pingTimer);
        pingTimer = null;
      }
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      for (const timer of flashTimers.values()) {
        clearTimeout(timer);
      }
      flashTimers.clear();
      if (
        wsRef.current &&
        (wsRef.current.readyState === WebSocket.CONNECTING ||
          wsRef.current.readyState === WebSocket.OPEN)
      ) {
        try {
          wsRef.current.close(1000, "unmount");
        } catch {
          // ignore
        }
      }
      wsRef.current = null;
    };
  }, [db.orgId, db.id]);

  // Re-subscribe live WebSocket whenever the user switches collections
  useEffect(() => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({ op: "unsubscribe", subId: "insp_col" }));
    if (selectedCollection) {
      ws.send(
        JSON.stringify({
          op: "subscribe",
          subId: "insp_col",
          collection: selectedCollection,
          collectionGroup: false,
          limit: 100,
          includeInitial: false,
        }),
      );
    }
  }, [selectedCollection]);

  async function loadCollection(colPath: string, preferPath?: string) {
    setSelectedCollection(colPath);
    setLoadingRecords(true);
    try {
      const res = await listRecordsFn({ data: { databaseId: db.id, collection: colPath } });
      if (!res.ok) {
        setRecordsError(res.error);
        setRecords([]);
        setRecordsTruncated(false);
        setSelectedPath(null);
        return;
      }
      setRecordsError(null);
      setRecords(res.records);
      setRecordsTruncated(res.truncated);
      // An unknown preferred path falls back to the first document (see selectedDocumentPath).
      setSelectedPath(preferPath ?? null);
    } finally {
      setLoadingRecords(false);
    }
  }

  async function selectCollection(colPath: string, preferPath?: string) {
    if (search.collection !== colPath) {
      void navigate({
        to: "/databases/$databaseId",
        params: { databaseId: db.id },
        search: {
          ...(activeTab !== "records" ? { tab: activeTab } : {}),
          collection: colPath,
        },
        replace: false,
      });
    }
    await loadCollection(colPath, preferPath);
  }

  // Keep selected collection in sync with browser Back/Forward navigation. Going back up from a
  // subcollection reselects the document it belongs to.
  useEffect(() => {
    const urlCol = search.collection;
    if (urlCol && urlCol !== selectedCollection) {
      void loadCollection(
        urlCol,
        (selectedCollection && documentLeadingTo(urlCol, selectedCollection)) ?? undefined,
      );
    }
  }, [search.collection]);

  async function refreshAll() {
    setRefreshing(true);
    try {
      await router.invalidate();
      if (selectedCollection) {
        const res = await listRecordsFn({
          data: { databaseId: db.id, collection: selectedCollection },
        });
        setRecordsError(res.ok ? null : res.error);
        if (res.ok) {
          setRecords(res.records);
          setRecordsTruncated(res.truncated);
        }
      }
    } finally {
      setRefreshing(false);
    }
  }

  function openCreateDialog(collection = selectedCollection ?? "items") {
    setNewCollection(collection);
    setNewId("");
    setNewDataJson('{\n  "title": "New item"\n}');
    setNewError(null);
    setCreateOpen(true);
  }

  async function handleCreateRecord(e: FormEvent) {
    e.preventDefault();
    if (!newCollection.trim() || savingNew) return;
    setSavingNew(true);
    setNewError(null);
    try {
      const res = await createRecordFn({
        data: {
          databaseId: db.id,
          collection: newCollection.trim(),
          id: newId.trim() || undefined,
          dataJson: newDataJson,
        },
      });
      if (!res.ok) {
        setNewError(res.error);
        return;
      }
      setCreateOpen(false);
      toastManager.add({ title: `Created ${res.record.path}`, type: "success" });
      await router.invalidate();
      await selectCollection(res.record.collection, res.record.path);
    } finally {
      setSavingNew(false);
    }
  }

  async function handleSaveInlineEdit(e: FormEvent) {
    e.preventDefault();
    if (!selectedRecord || savingEdit) return;
    setSavingEdit(true);
    setEditError(null);
    try {
      const res = await updateRecordFn({
        data: {
          databaseId: db.id,
          path: selectedRecord.path,
          dataJson: editJson,
          ifVersion: selectedRecord.version,
        },
      });
      if (!res.ok) {
        setEditError(res.error);
        return;
      }
      setRecords((prev) => prev.map((r) => (r.path === res.record.path ? res.record : r)));
      setEditDraft(null);
      toastManager.add({
        title: `Saved ${res.record.path} (v${res.record.version})`,
        type: "success",
      });
      await router.invalidate();
    } finally {
      setSavingEdit(false);
    }
  }

  async function handleConfirmDelete() {
    if (!deleteTarget || deleting) return;
    setDeleting(true);
    try {
      const res = await deleteRecordFn({
        data: { databaseId: db.id, path: deleteTarget.path },
      });
      if (!res.ok) {
        toastManager.add({ title: "Delete failed", description: res.error, type: "error" });
        return;
      }
      setRecords((prev) => prev.filter((r) => r.path !== deleteTarget.path));
      toastManager.add({ title: `Deleted ${deleteTarget.path}`, type: "success" });
      setDeleteTarget(null);
      await router.invalidate();
    } finally {
      setDeleting(false);
    }
  }

  function formatJsonEditor(
    current: string,
    setter: (v: string) => void,
    onError: (m: string) => void,
  ) {
    try {
      const parsed = JSON.parse(current);
      setter(JSON.stringify(parsed, null, 2));
      onError("");
    } catch (err) {
      onError(`Invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function handleCreateCheckpoint(e: FormEvent) {
    e.preventDefault();
    if (creatingCheckpoint) return;
    setCreatingCheckpoint(true);
    try {
      const res = await createCheckpointFn({
        data: { databaseId: db.id, label: checkpointLabel.trim() || undefined },
      });
      if (!res.ok) {
        toastManager.add({ title: "Checkpoint failed", description: res.error, type: "error" });
        return;
      }
      setCheckpoints((prev) => [res.checkpoint, ...prev]);
      setCheckpointLabel("");
      toastManager.add({
        title: "Created checkpoint",
        description: res.checkpoint.checkpointId,
        type: "success",
      });
    } finally {
      setCreatingCheckpoint(false);
    }
  }

  async function handleConfirmRollback() {
    if (!rollbackTarget || rollingBack) return;
    setRollingBack(true);
    try {
      const res = await rollbackCheckpointFn({
        data: { databaseId: db.id, checkpointId: rollbackTarget.checkpointId },
      });
      if (!res.ok) {
        toastManager.add({ title: "Rollback failed", description: res.error, type: "error" });
        return;
      }
      toastManager.add({
        title: `Restored checkpoint ${rollbackTarget.checkpointId}`,
        type: "success",
      });
      setRollbackTarget(null);
      await refreshAll();
    } finally {
      setRollingBack(false);
    }
  }

  const busyBar = refreshing || loadingRecords || savingNew || savingEdit || deleting;

  return (
    <div className="flex min-h-screen flex-col">
      {busyBar && (
        <div className="animate-flamingo-progress fixed inset-x-0 top-0 z-50 h-0.5" />
      )}

      {/* Full-width Studio Top Header */}
      <header className="sticky top-0 z-30 border-b border-border bg-background/90 backdrop-blur-md">
        <ImpersonationBanner impersonating={impersonating} containerClassName="max-w-[1600px]" />
        <div className="mx-auto flex max-w-[1600px] flex-wrap items-center justify-between gap-2.5 px-4 py-3 sm:gap-3 sm:px-5">
          <div className="flex min-w-0 flex-wrap items-center gap-2 sm:gap-2.5">
            <Button variant="outline" size="sm" render={<Link to="/" />}>
              <ArrowLeft className="size-3.5" />
              <span>Console</span>
            </Button>
            <span className="text-muted-foreground/40">/</span>
            <div className="flex min-w-0 items-center gap-2">
              <span className="text-lg" aria-hidden="true">
                🦩
              </span>
              <h1 className="truncate text-base font-bold tracking-tight">{db.name}</h1>
              <button
                type="button"
                disabled={togglingStar}
                onClick={() => void handleToggleStar()}
                title={starred ? `Unstar ${db.name}` : `Star ${db.name}`}
                aria-label={starred ? `Unstar ${db.name}` : `Star ${db.name}`}
                aria-pressed={starred}
                className={`inline-flex size-7 items-center justify-center rounded-md transition-colors hover:bg-accent ${
                  starred ? "text-amber-400" : "text-muted-foreground hover:text-amber-300"
                }`}
              >
                <Star className={`size-4 ${starred ? "fill-amber-400" : ""}`} />
              </button>
              <button
                type="button"
                disabled={togglingMute}
                onClick={() => void handleToggleMute()}
                title={
                  muted
                    ? `Unmute inbox alerts for ${db.name}`
                    : `Mute inbox alerts for ${db.name}`
                }
                aria-label={
                  muted
                    ? `Unmute inbox alerts for ${db.name}`
                    : `Mute inbox alerts for ${db.name}`
                }
                aria-pressed={muted}
                className={`inline-flex size-7 items-center justify-center rounded-md transition-colors hover:bg-accent ${
                  muted ? "text-amber-300" : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {muted ? <BellOff className="size-3.5" /> : <Bell className="size-3.5" />}
              </button>
              <CopyableId
                value={db.id}
                label="database ID"
                variant="pill"
                className="max-w-[190px] sm:max-w-none"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="hidden items-center gap-1.5 rounded-lg border border-border/80 bg-card/70 px-2.5 py-1 text-xs text-muted-foreground lg:flex">
              <span
                className={`inline-flex items-center gap-1 font-medium ${
                  liveStatus === "live" ? "text-emerald-300" : "text-amber-300"
                }`}
              >
                <span
                  className={`size-1.5 rounded-full ${
                    liveStatus === "live" ? "bg-emerald-400" : "animate-pulse bg-amber-400"
                  }`}
                />
                {liveStatus === "live"
                  ? "Live"
                  : liveStatus === "connecting"
                    ? "Connecting…"
                    : "Reconnecting…"}
              </span>
              <span className="text-border">·</span>
              <span>
                <strong className="text-foreground">{overview.totalRecords}</strong> records
              </span>
              <span className="text-border">·</span>
              <span>
                <strong className="text-foreground">{overview.collections.length}</strong>{" "}
                collections
              </span>
              <span className="text-border">·</span>
              <span className="font-mono">seq #{liveSeq}</span>
              <span className="text-border">·</span>
              <span>
                <strong className="text-foreground">{livePresence.length}</strong> online
              </span>
            </div>

            {overview.isOwner && (
              <Button
                variant={installedExtensions.length > 0 ? "secondary" : "outline"}
                size="sm"
                onClick={() => {
                  setExtensionError(null);
                  setExtensionsDialogOpen(true);
                }}
                title="Manage capability-isolated site extensions installed on this database"
              >
                <MessageSquare className="size-3.5" />
                <span>
                  Extensions{installedExtensions.length > 0 ? ` (${installedExtensions.length})` : ""}
                </span>
              </Button>
            )}

            <Button variant="outline" size="sm" disabled={refreshing} onClick={refreshAll}>
              <RefreshCw className={`size-3.5 ${refreshing ? "animate-spin" : ""}`} />
              <span>Refresh</span>
            </Button>
            {db.hasSite && (
              <Button
                size="sm"
                render={
                  <a
                    href={`${siteBaseUrl}${!db.siteRoute || db.siteRoute === "/" ? "/" : db.siteRoute.startsWith("/") ? db.siteRoute : `/${db.siteRoute}`}`}
                    target="_blank"
                    rel="noreferrer"
                  />
                }
              >
                <Globe className="size-3.5" />
                <span>Open Site</span>
                <ExternalLink className="size-3" />
              </Button>
            )}
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main className="mx-auto flex w-full max-w-[1600px] flex-1 flex-col px-4 py-4 sm:px-5">
        <Tabs
          value={activeTab}
          onValueChange={(next) => {
            const tab = String(next) as InspectorTab;
            void navigate({
              to: "/databases/$databaseId",
              params: { databaseId: db.id },
              search: {
                ...(tab !== "records" ? { tab } : {}),
                ...(selectedCollection ? { collection: selectedCollection } : {}),
              },
              replace: false,
            });
          }}
          className="flex flex-1 flex-col gap-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <TabsList className="flex-wrap">
              <TabsTrigger value="records">
                <Database className="size-3.5" />
                Records
              </TabsTrigger>
              {overview.isOwner && (
                <>
                  <TabsTrigger value="rules">
                    <ShieldCheck className="size-3.5" />
                    Security Rules
                  </TabsTrigger>
                  <TabsTrigger value="checkpoints">
                    <History className="size-3.5" />
                    Checkpoints ({checkpoints.length})
                  </TabsTrigger>
                  <TabsTrigger value="internals">
                    <Layers className="size-3.5" />
                    Assets, Roles &amp; Indexes
                  </TabsTrigger>
                  <TabsTrigger value="template">
                    <LayoutTemplate className="size-3.5" />
                    Template
                  </TabsTrigger>
                  <TabsTrigger value="logs">
                    <Terminal className="size-3.5" />
                    Logs
                  </TabsTrigger>
                </>
              )}
              <TabsTrigger value="audit">
                <ScrollText className="size-3.5" />
                Audit Log
              </TabsTrigger>
            </TabsList>

            <div className="flex items-center gap-2">
              {activeTab === "records" && (
                <Button variant="outline" size="sm" onClick={() => setImportOpen(true)}>
                  <Upload /> Import CSV
                </Button>
              )}
              <Button size="sm" onClick={() => openCreateDialog()}>
                <Plus className="size-3.5" />
                <span>New Record</span>
              </Button>
            </div>
          </div>

          {/* TAB 1: Full-Height 3-Pane Studio Records Inspector */}
          <TabsContent value="records" className="flex flex-1 flex-col">
            <div className="grid flex-1 overflow-hidden rounded-xl border border-border bg-card/90 shadow-sm lg:min-h-[calc(100vh-170px)] lg:grid-cols-[220px_320px_1fr]">
              {/* Pane 1: Collections */}
              <aside className="flex max-h-56 flex-col border-b border-border bg-background/40 lg:max-h-none lg:border-r lg:border-b-0">
                <div className="flex items-center justify-between border-b border-border/80 px-3.5 py-2.5">
                  <span className="text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                    Collections
                  </span>
                  <span className="font-mono text-[11px] text-muted-foreground">
                    {collectionIndex.roots.length}
                  </span>
                </div>

                <div className="flex-1 space-y-4 overflow-y-auto p-2.5">
                  {collectionIndex.roots.length === 0 ? (
                    <div className="px-2 py-6 text-center text-xs text-muted-foreground">
                      No collections yet.
                      <div className="mt-2">
                        <Button size="xs" onClick={() => openCreateDialog()}>
                          <Plus className="size-3" />
                          Create Record
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <CollectionSidebar
                      roots={collectionIndex.roots}
                      selectedCollection={selectedCollection}
                      onOpen={(collection) => void selectCollection(collection)}
                    />
                  )}
                </div>
              </aside>

              {/* Pane 2: Documents List */}
              <section className="flex max-h-72 flex-col border-b border-border bg-background/20 lg:max-h-none lg:border-r lg:border-b-0">
                <div className="space-y-2 border-b border-border/80 px-3 py-2.5">
                  <div className="flex items-center justify-between gap-2">
                    {selectedCollection ? (
                      <CollectionBreadcrumbs
                        collection={selectedCollection}
                        onOpen={(collection, document) => void selectCollection(collection, document)}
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
                    <Search className="pointer-events-none absolute top-2 left-2.5 size-3.5 text-muted-foreground" />
                    <Input
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      placeholder="Filter documents…"
                      className="h-9 pl-8 sm:h-7.5 sm:text-xs"
                    />
                  </div>
                </div>

                <div className="flex-1 divide-y divide-border/60 overflow-y-auto">
                  {loadingRecords ? (
                    <div className="flex items-center gap-2 px-4 py-8 text-xs text-muted-foreground">
                      <Loader2 className="size-3.5 animate-spin" />
                      <span>Loading {selectedCollection}…</span>
                    </div>
                  ) : recordsError ? (
                    <div role="alert" className="m-3 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2.5 text-xs">
                      <p className="font-medium text-destructive">Could not list {selectedCollection}</p>
                      <p className="mt-1 whitespace-pre-wrap break-words text-muted-foreground">{recordsError}</p>
                    </div>
                  ) : filteredRecords.length === 0 && filteredDataLessIds.length === 0 ? (
                    <div className="px-4 py-10 text-center text-xs text-muted-foreground">
                      {records.length === 0 && dataLessDocumentIds.length === 0
                        ? "No documents in this collection."
                        : "No documents match your filter."}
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
                          onSelect={() => setSelectedPath(rec.path)}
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
                            onSelect={() => setSelectedPath(path)}
                          >
                            <div className="truncate text-xs text-muted-foreground italic">
                              {recordsTruncated ? "Not in the listed records" : "No data"} · holds subcollections
                            </div>
                          </DocumentRow>
                        );
                      })}
                    </>
                  )}
                </div>
              </section>

              {/* Pane 3: Document Inspector & Live Editor */}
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
                          ? `This document holds subcollections but is not among the first ${records.length} records listed, so its data is not shown here.`
                          : "No record exists at this path. It only holds subcollections, the way a folder holds files."}
                      </p>
                      <SubcollectionList
                        documentPath={selectedDocumentPath}
                        subcollections={selectedSubcollections}
                        onOpen={(collection) => void selectCollection(collection)}
                        onAdd={openCreateDialog}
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
                            onClick={() => setDetailMode("fields")}
                            className={`inline-flex items-center gap-1 rounded px-2 py-1 text-xs font-medium transition-colors ${
                              detailMode === "fields"
                                ? "bg-primary/15 text-pink-100"
                                : "text-muted-foreground hover:text-foreground"
                            }`}
                          >
                            <ListTree className="size-3" />
                            Fields
                          </button>
                          <button
                            type="button"
                            onClick={() => setDetailMode("json")}
                            className={`inline-flex items-center gap-1 rounded px-2 py-1 text-xs font-medium transition-colors ${
                              detailMode === "json"
                                ? "bg-primary/15 text-pink-100"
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
                          onClick={() => setDeleteTarget(selectedRecord)}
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
                                    <td className="px-3 py-2.5 font-mono font-medium break-words text-pink-200">
                                      {field}
                                    </td>
                                    <td className="min-w-0 px-3 py-2.5">
                                      <FieldValueRenderer
                                        value={value}
                                        fieldPath={field}
                                        onEditAsset={(fieldPath, assetId) =>
                                          setAssetEditTarget({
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
                          onOpen={(collection) => void selectCollection(collection)}
                          onAdd={openCreateDialog}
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
                      <form
                        onSubmit={handleSaveInlineEdit}
                        className="flex flex-1 flex-col gap-3 p-4"
                      >
                        {externalConflictVersion !== null && (
                          <Alert>
                            <div className="text-xs">
                              Updated externally to <strong>v{externalConflictVersion}</strong>{" "}
                              while you were editing.
                            </div>
                            <Button
                              type="button"
                              size="xs"
                              variant="outline"
                              onClick={() => {
                                setEditDraft(null);
                                setExternalConflictVersion(null);
                                setEditError(null);
                              }}
                            >
                              Reload v{externalConflictVersion}
                            </Button>
                          </Alert>
                        )}
                        <Textarea
                          value={editJson}
                          onChange={(e) => setEditJson(e.target.value)}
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
                                formatJsonEditor(editJson, setEditJson, (m) =>
                                  setEditError(m || null),
                                )
                              }
                            >
                              Format JSON
                            </Button>
                            {isDirty && (
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                onClick={() => {
                                  setEditDraft(null);
                                  setEditError(null);
                                }}
                              >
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
            </div>
          </TabsContent>

          {/* TAB 2: Security Rules, Rules Playground & Security Audit */}
          {overview.rules && (
            <TabsContent value="rules">
              <RulesEditor
                databaseId={db.id}
                initialRules={overview.rules}
                onPublished={() => router.invalidate()}
              />
            </TabsContent>
          )}

          {/* Template sharing */}
          {overview.template !== undefined && (
            <TabsContent value="template">
              <TemplateSettings
                databaseId={db.id}
                databaseName={db.name}
                totalRecords={overview.totalRecords}
                initialTemplate={overview.template}
              />
            </TabsContent>
          )}

          {/* TAB 3: PITR Checkpoints */}
          {overview.isOwner && (
            <TabsContent value="checkpoints">
              <Card>
                <CardHeader>
                  <CardTitle className="flex items-center gap-2">
                    <History className="size-4 text-primary" />
                    Database Checkpoints
                  </CardTitle>
                  <CardDescription>
                    Save a checkpoint so you can restore the database later.
                  </CardDescription>
                </CardHeader>
                <CardContent className="space-y-4">
                  <form
                    onSubmit={handleCreateCheckpoint}
                    className="flex flex-wrap items-center gap-2.5"
                  >
                    <Input
                      value={checkpointLabel}
                      onChange={(e) => setCheckpointLabel(e.target.value)}
                      placeholder="Optional label (e.g. before-migration)"
                      disabled={creatingCheckpoint}
                      className="max-w-xs"
                    />
                    <Button type="submit" disabled={creatingCheckpoint}>
                      {creatingCheckpoint ? (
                        <>
                          <Loader2 className="size-4 animate-spin" />
                          <span>Capturing…</span>
                        </>
                      ) : (
                        <>
                          <Plus className="size-4" />
                          <span>Create Checkpoint</span>
                        </>
                      )}
                    </Button>
                  </form>

                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Checkpoint</TableHead>
                        <TableHead>Created</TableHead>
                        <TableHead>Action</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {checkpoints.length === 0 ? (
                        <TableRow>
                          <TableCell colSpan={3} className="text-muted-foreground">
                            No checkpoints captured yet.
                          </TableCell>
                        </TableRow>
                      ) : (
                        checkpoints.map((chk) => (
                          <TableRow key={chk.checkpointId}>
                            <TableCell>
                              <div className="font-medium text-foreground">
                                {chk.label || "Unnamed checkpoint"}
                              </div>
                              <code className="font-mono text-xs text-muted-foreground">
                                {chk.checkpointId}
                              </code>
                            </TableCell>
                            <TableCell>
                              <code className="font-mono text-xs text-muted-foreground">
                                {chk.createdAt.slice(0, 19).replace("T", " ")}
                              </code>
                            </TableCell>
                            <TableCell>
                              <Button
                                size="xs"
                                variant="outline"
                                onClick={() => setRollbackTarget(chk)}
                              >
                                <RotateCcw className="size-3" />
                                <span>Rollback</span>
                              </Button>
                            </TableCell>
                          </TableRow>
                        ))
                      )}
                    </TableBody>
                  </Table>
                </CardContent>
              </Card>
            </TabsContent>
          )}

          {/* TAB 4: Assets, Roles, Sessions & Indexes */}
          {overview.isOwner && (
            <TabsContent value="internals">
              <div className="space-y-4">
                <div className="grid gap-4 lg:grid-cols-2">
                  {/* Database Roles */}
                  <Card>
                    <CardHeader>
                      <CardTitle className="flex items-center gap-2">
                        <KeyRound className="size-4 text-primary" />
                        Database-Scoped Roles
                      </CardTitle>
                    </CardHeader>
                    <CardContent>
                      <Table>
                        <TableHeader>
                          <TableRow>
                            <TableHead>Principal</TableHead>
                            <TableHead>Roles</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {(overview.roles ?? []).length === 0 ? (
                            <TableRow>
                              <TableCell colSpan={2} className="text-muted-foreground">
                                No database-scoped roles assigned.
                              </TableCell>
                            </TableRow>
                          ) : (
                            (overview.roles ?? []).map((r) => (
                              <TableRow key={r.principalId}>
                                <TableCell>
                                  <code className="font-mono text-xs">{r.principalId}</code>
                                </TableCell>
                                <TableCell>
                                  <div className="flex flex-wrap gap-1">
                                    {r.roles.map((role) => (
                                      <Badge
                                        key={role}
                                        variant="secondary"
                                        className="font-mono text-[10px]"
                                      >
                                        {role}
                                      </Badge>
                                    ))}
                                  </div>
                                </TableCell>
                              </TableRow>
                            ))
                          )}
                        </TableBody>
                      </Table>
                    </CardContent>
                  </Card>

                  {/* Live Presence */}
                  <Card>
                    <CardHeader>
                      <CardTitle className="flex items-center gap-2">
                        <Users className="size-4 text-emerald-400" />
                        Active Presence ({livePresence.length})
                      </CardTitle>
                    </CardHeader>
                    <CardContent>
                      <Table>
                        <TableHeader>
                          <TableRow>
                            <TableHead>Viewer</TableHead>
                            <TableHead>Route</TableHead>
                            <TableHead className="text-right">Tabs</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {livePresence.length === 0 ? (
                            <TableRow>
                              <TableCell colSpan={3} className="text-muted-foreground">
                                No live viewers connected right now.
                              </TableCell>
                            </TableRow>
                          ) : (
                            livePresence.map((v) => {
                              const relRoute = v.page.startsWith(siteBaseUrl)
                                ? v.page.slice(siteBaseUrl.length) || "/"
                                : v.page;
                              return (
                                <TableRow key={v.id}>
                                  <TableCell className="font-medium whitespace-nowrap">
                                    {v.name}
                                  </TableCell>
                                  <TableCell className="max-w-52">
                                    <code
                                      title={v.page}
                                      className="block truncate font-mono text-xs text-muted-foreground"
                                    >
                                      {relRoute}
                                    </code>
                                  </TableCell>
                                  <TableCell className="text-right font-mono text-xs">
                                    {v.tabs}
                                  </TableCell>
                                </TableRow>
                              );
                            })
                          )}
                        </TableBody>
                      </Table>
                    </CardContent>
                  </Card>
                </div>

                {/* Assets */}
                <Card>
                  <CardHeader>
                    <CardTitle className="flex items-center gap-2">
                      <HardDrive className="size-4 text-primary" />
                      Assets ({(overview.assets ?? []).length})
                    </CardTitle>
                  </CardHeader>
                  <CardContent>
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>Asset</TableHead>
                          <TableHead>MIME</TableHead>
                          <TableHead>Size</TableHead>
                          <TableHead>Status</TableHead>
                          <TableHead>Refs</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {(overview.assets ?? []).length === 0 ? (
                          <TableRow>
                            <TableCell colSpan={5} className="text-muted-foreground">
                              No assets stored in this database.
                            </TableCell>
                          </TableRow>
                        ) : (
                          (overview.assets ?? []).map((a) => (
                            <TableRow key={a.id}>
                              <TableCell>
                                <div className="font-medium text-foreground">{a.filename}</div>
                                <code className="font-mono text-xs text-muted-foreground">
                                  {a.id}
                                </code>
                              </TableCell>
                              <TableCell>
                                <code className="font-mono text-xs">{a.mimeType}</code>
                              </TableCell>
                              <TableCell className="font-mono text-xs">
                                {formatBytes(a.sizeBytes)}
                              </TableCell>
                              <TableCell>
                                <Badge
                                  variant={a.status === "committed" ? "success" : "secondary"}
                                >
                                  {a.status}
                                </Badge>
                              </TableCell>
                              <TableCell className="font-mono text-xs">{a.refCount}</TableCell>
                            </TableRow>
                          ))
                        )}
                      </TableBody>
                    </Table>
                  </CardContent>
                </Card>

                {/* Indexed Fields & Sessions */}
                <div className="grid gap-4 lg:grid-cols-2">
                  <Card>
                    <CardHeader>
                      <CardTitle>Indexed Fields</CardTitle>
                    </CardHeader>
                    <CardContent>
                      <Table>
                        <TableHeader>
                          <TableRow>
                            <TableHead>Collection</TableHead>
                            <TableHead>Field</TableHead>
                            <TableHead>Entries</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {(overview.indexes ?? []).length === 0 ? (
                            <TableRow>
                              <TableCell colSpan={3} className="text-muted-foreground">
                                No index entries. Declare indexedFields in the rules bundle to index fields.
                              </TableCell>
                            </TableRow>
                          ) : (
                            (overview.indexes ?? []).map((idx) => (
                              <TableRow key={`${idx.collectionPath}:${idx.field}`}>
                                <TableCell>
                                  <code className="font-mono text-xs">{idx.collectionPath}</code>
                                </TableCell>
                                <TableCell>
                                  <code className="font-mono text-xs text-primary">
                                    {idx.field}
                                  </code>
                                </TableCell>
                                <TableCell className="font-mono text-xs">{idx.entries}</TableCell>
                              </TableRow>
                            ))
                          )}
                        </TableBody>
                      </Table>
                    </CardContent>
                  </Card>

                  <Card>
                    <CardHeader>
                      <CardTitle>Agent Sessions ({(overview.sessions ?? []).length})</CardTitle>
                    </CardHeader>
                    <CardContent>
                      <Table>
                        <TableHeader>
                          <TableRow>
                            <TableHead>Session</TableHead>
                            <TableHead>Status</TableHead>
                            <TableHead>Humans</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {(overview.sessions ?? []).length === 0 ? (
                            <TableRow>
                              <TableCell colSpan={3} className="text-muted-foreground">
                                No agent sessions recorded.
                              </TableCell>
                            </TableRow>
                          ) : (
                            (overview.sessions ?? []).map((s) => (
                              <TableRow key={s.id}>
                                <TableCell>
                                  <code className="font-mono text-xs">{s.id}</code>
                                  <div className="font-mono text-[11px] text-muted-foreground">
                                    {s.agentId}
                                  </div>
                                </TableCell>
                                <TableCell>
                                  <Badge variant={s.status === "active" ? "success" : "outline"}>
                                    {s.status}
                                  </Badge>
                                </TableCell>
                                <TableCell className="font-mono text-xs">
                                  {s.participants.length}
                                </TableCell>
                              </TableRow>
                            ))
                          )}
                        </TableBody>
                      </Table>
                    </CardContent>
                  </Card>
                </div>
              </div>
            </TabsContent>
          )}
          {overview.isOwner && (
            <TabsContent value="logs">
              <LogsPanel databaseId={overview.database.id} />
            </TabsContent>
          )}
          <TabsContent value="audit">
            <AuditLogPanel scope="database" databaseId={overview.database.id} />
          </TabsContent>
        </Tabs>
      </main>

      {importOpen && (
        <Suspense fallback={null}>
          <ImportCsvDialog
            databaseId={db.id}
            initialCollection={selectedCollection && !isReservedPath(selectedCollection) ? selectedCollection : ""}
            close={() => setImportOpen(false)}
            onImported={async (collection, count) => {
              setImportOpen(false);
              toastManager.add({ title: `Imported ${count} records into ${collection}`, type: "success" });
              await router.invalidate();
              await selectCollection(collection);
            }}
          />
        </Suspense>
      )}

      {/* Create Record Dialog */}
      <Dialog open={createOpen} onOpenChange={(open) => !savingNew && setCreateOpen(open)}>
        <DialogContent className="w-[min(94vw,620px)]">
          <DialogHeader>
            <DialogTitle>Create Record</DialogTitle>
            <DialogDescription>
              Insert a JSON document into any collection (or nested collection path).
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={handleCreateRecord} className="space-y-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <label className="text-xs font-medium text-muted-foreground">Collection</label>
                <Input
                  value={newCollection}
                  onChange={(e) => setNewCollection(e.target.value)}
                  placeholder="tasks"
                  required
                />
              </div>
              <div className="space-y-1">
                <label className="text-xs font-medium text-muted-foreground">
                  Record ID (optional)
                </label>
                <Input
                  value={newId}
                  onChange={(e) => setNewId(e.target.value)}
                  placeholder="Auto-generated ID"
                />
              </div>
            </div>
            <div className="space-y-1">
              <div className="flex items-center justify-between">
                <label className="text-xs font-medium text-muted-foreground">JSON Data</label>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={() =>
                    formatJsonEditor(newDataJson, setNewDataJson, (m) => setNewError(m || null))
                  }
                >
                  Format JSON
                </Button>
              </div>
              <Textarea
                value={newDataJson}
                onChange={(e) => setNewDataJson(e.target.value)}
                rows={10}
              />
            </div>
            {newError && <Alert variant="destructive">{newError}</Alert>}
            <DialogFooter>
              <DialogClose render={<Button type="button" variant="outline" disabled={savingNew} />}>
                Cancel
              </DialogClose>
              <Button type="submit" disabled={savingNew}>
                {savingNew ? (
                  <>
                    <Loader2 className="size-4 animate-spin" />
                    <span>Creating…</span>
                  </>
                ) : (
                  <span>Create Record</span>
                )}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Delete Record Confirmation Dialog */}
      <Dialog
        open={deleteTarget !== null}
        onOpenChange={(open) => !open && !deleting && setDeleteTarget(null)}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete record?</DialogTitle>
            <DialogDescription>
              Permanently delete <code className="font-mono text-xs">{deleteTarget?.path}</code>?
              LiveQuery subscribers will receive a delete event immediately.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose render={<Button variant="outline" disabled={deleting} />}>
              Cancel
            </DialogClose>
            <Button variant="destructive" disabled={deleting} onClick={handleConfirmDelete}>
              {deleting ? (
                <>
                  <Loader2 className="size-4 animate-spin" />
                  <span>Deleting…</span>
                </>
              ) : (
                <span>Delete Record</span>
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Asset Partial Edit (Find/Replace) Dialog */}
      {assetEditTarget && (
        <AssetPartialEditDialog
          open={true}
          onOpenChange={(open) => {
            if (!open) setAssetEditTarget(null);
          }}
          databaseId={db.id}
          record={assetEditTarget.record}
          field={assetEditTarget.field}
          assetId={assetEditTarget.assetId}
          onApplied={(updated) => {
            setRecords((prev) => prev.map((r) => (r.path === updated.path ? updated : r)));
            setEditDraft(null);
            void router.invalidate();
          }}
        />
      )}

      {/* Rollback Checkpoint Confirmation Dialog */}
      <Dialog
        open={rollbackTarget !== null}
        onOpenChange={(open) => !open && !rollingBack && setRollbackTarget(null)}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Restore this checkpoint?</DialogTitle>
            <DialogDescription>
              Restore <strong className="text-foreground">{db.name}</strong> to checkpoint{" "}
              <code className="font-mono text-xs">{rollbackTarget?.checkpointId}</code> (
              {rollbackTarget?.label || "unnamed"})? Changes made after this checkpoint will be
              reverted.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose render={<Button variant="outline" disabled={rollingBack} />}>
              Cancel
            </DialogClose>
            <Button variant="destructive" disabled={rollingBack} onClick={handleConfirmRollback}>
              {rollingBack ? (
                <>
                  <Loader2 className="size-4 animate-spin" />
                  <span>Restoring…</span>
                </>
              ) : (
                <span>Confirm Rollback</span>
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={extensionsDialogOpen} onOpenChange={(open) => !extensionBusy && setExtensionsDialogOpen(open)}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>Site Extensions</DialogTitle>
            <DialogDescription>
              Isolated extensions mounted on hosted sites in this database. Each runs in its own sandbox
              with data scoped to <code className="font-mono">ext:&lt;id&gt;</code>.
            </DialogDescription>
          </DialogHeader>

          <div className="flex flex-col gap-4 py-2">
            {extensionError && (
              <Alert variant="destructive" className="text-xs">
                {extensionError}
              </Alert>
            )}

            <div className="flex flex-col gap-2">
              <div className="text-xs font-medium text-muted-foreground">Installed</div>
              {installedExtensions.length === 0 ? (
                <div className="rounded-md border border-border/70 bg-muted/30 px-3 py-3 text-xs text-muted-foreground">
                  No extensions installed yet.
                </div>
              ) : (
                installedExtensions.map((ext) => (
                  <div
                    key={`${ext.scope}:${ext.id}`}
                    className="flex items-center justify-between gap-3 rounded-md border border-border bg-card px-3 py-2"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 text-sm font-medium">
                        <span>{ext.name}</span>
                        <Badge variant="secondary" className="font-mono text-[10px]">
                          v{ext.version}
                        </Badge>
                        {ext.scope === "org" && (
                          <Badge variant="outline" className="text-[10px]">
                            Org-wide
                          </Badge>
                        )}
                      </div>
                      <div className="truncate font-mono text-[11px] text-muted-foreground">
                        {ext.namespace} · {ext.sha256.slice(0, 12)}
                      </div>
                    </div>
                    {ext.scope === "database" && (
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={extensionBusy}
                        onClick={async () => {
                          setExtensionBusy(true);
                          setExtensionError(null);
                          try {
                            const res = await removeExtensionFn({
                              data: { databaseId: db.id, extensionId: ext.id },
                            });
                            if (res.ok) {
                              setInstalledExtensions((prev) =>
                                prev.filter((item) => !(item.scope === "database" && item.id === ext.id)),
                              );
                              await router.invalidate();
                            } else {
                              setExtensionError(res.error);
                            }
                          } finally {
                            setExtensionBusy(false);
                          }
                        }}
                      >
                        Remove
                      </Button>
                    )}
                  </div>
                ))
              )}
            </div>

            {overview.featuredExtensions.length > 0 && (
              <div className="flex flex-col gap-2">
                <div className="text-xs font-medium text-muted-foreground">Featured Extensions</div>
                {overview.featuredExtensions.map((feat) => {
                  const already = installedExtensions.some((e) => e.id === feat.id);
                  return (
                    <div
                      key={feat.slug}
                      className="flex items-center justify-between gap-3 rounded-md border border-border/70 px-3 py-2"
                    >
                      <div className="min-w-0">
                        <div className="text-sm font-medium">{feat.name}</div>
                        <div className="text-xs text-muted-foreground">{feat.description}</div>
                      </div>
                      <Button
                        size="xs"
                        variant={already ? "secondary" : "default"}
                        disabled={extensionBusy || already}
                        onClick={async () => {
                          setExtensionBusy(true);
                          setExtensionError(null);
                          try {
                            const res = await installExtensionFn({
                              data: { databaseId: db.id, source: feat.slug },
                            });
                            if (res.ok) {
                              setInstalledExtensions((prev) => [
                                ...prev.filter((e) => e.id !== res.extension.id),
                                res.extension,
                              ]);
                              await router.invalidate();
                            } else {
                              setExtensionError(res.error);
                            }
                          } finally {
                            setExtensionBusy(false);
                          }
                        }}
                      >
                        {already ? "Installed" : "Install"}
                      </Button>
                    </div>
                  );
                })}
              </div>
            )}

            <div className="flex flex-col gap-2">
              <div className="text-xs font-medium text-muted-foreground">
                Install from Release Tarball URL (<code className="font-mono">.tar.gz</code>)
              </div>
              <div className="flex items-center gap-2">
                <Input
                  placeholder="https://github.com/org/repo/releases/download/.../ext.tar.gz"
                  value={extensionSourceUrl}
                  onChange={(e) => setExtensionSourceUrl(e.target.value)}
                  disabled={extensionBusy}
                />
                <Button
                  size="sm"
                  disabled={extensionBusy || !extensionSourceUrl.trim()}
                  onClick={async () => {
                    setExtensionBusy(true);
                    setExtensionError(null);
                    try {
                      const res = await installExtensionFn({
                        data: { databaseId: db.id, source: extensionSourceUrl.trim() },
                      });
                      if (res.ok) {
                        setInstalledExtensions((prev) => [
                          ...prev.filter((e) => e.id !== res.extension.id),
                          res.extension,
                        ]);
                        setExtensionSourceUrl("");
                        await router.invalidate();
                      } else {
                        setExtensionError(res.error);
                      }
                    } finally {
                      setExtensionBusy(false);
                    }
                  }}
                >
                  Install
                </Button>
              </div>
              <div className="text-[11px] text-muted-foreground">
                Or push a local extension directly from the CLI:{" "}
                <code className="font-mono">npx @semistrict/flamingo extensions push ./extensions/comments --db {db.id}</code>
              </div>
            </div>
          </div>

          <DialogFooter>
            <DialogClose render={<Button variant="outline">Close</Button>} />
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** One document in the documents pane: a listed record, or a data-less document holding subcollections. */
function DocumentRow({
  id,
  selected,
  flash,
  dataLess = false,
  subcollections,
  badge,
  onSelect,
  children,
}: {
  id: string;
  selected: boolean;
  flash?: "create" | "update";
  dataLess?: boolean;
  subcollections: number;
  badge?: string;
  onSelect: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onSelect}
      aria-current={selected ? "true" : undefined}
      className={`flex w-full flex-col gap-1 border-l-2 px-3.5 py-2.5 text-left transition-colors ${
        flash === "create"
          ? "border-l-emerald-400 bg-emerald-500/15"
          : flash === "update"
            ? "border-l-amber-400 bg-amber-500/12"
            : selected
              ? "border-l-primary bg-primary/10"
              : "border-l-transparent hover:bg-muted/40"
      }`}
    >
      <div className="flex items-center justify-between gap-2">
        <code
          className={`truncate font-mono text-xs font-semibold ${
            dataLess ? "text-muted-foreground italic" : "text-foreground"
          }`}
        >
          {id}
        </code>
        <span className="flex shrink-0 items-center gap-1">
          {subcollections > 0 && (
            <Badge
              variant="outline"
              className="gap-1 px-1.5 py-0 font-mono text-[10px]"
              title={`${subcollections} ${subcollections === 1 ? "subcollection" : "subcollections"}`}
            >
              <FolderOpen className="size-2.5" />
              {subcollections}
            </Badge>
          )}
          {badge && (
            <Badge variant="outline" className="px-1.5 py-0 font-mono text-[10px]">
              {badge}
            </Badge>
          )}
        </span>
      </div>
      {children}
    </button>
  );
}

function FieldValueRenderer({
  value,
  fieldPath,
  onEditAsset,
}: {
  value: unknown;
  fieldPath: string;
  onEditAsset?: (fieldPath: string, assetId: string) => void;
}) {
  if (value === null) {
    return <span className="font-mono text-muted-foreground italic">null</span>;
  }
  if (typeof value === "boolean") {
    return (
      <Badge variant={value ? "success" : "outline"} className="font-mono text-[10px]">
        {String(value)}
      </Badge>
    );
  }
  if (typeof value === "number") {
    return <span className="font-mono text-sky-300">{String(value)}</span>;
  }
  if (typeof value === "string") {
    if (value.length > 220 || value.includes("\n")) {
      return (
        <pre className="max-h-48 overflow-auto rounded-md border border-border/70 bg-background/80 p-2 font-mono text-[11px] leading-4.5 break-all whitespace-pre-wrap text-foreground/90">
          {value}
        </pre>
      );
    }
    return <span className="break-words text-foreground">{value}</span>;
  }
  if (typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    if (typeof obj.$ts === "string") {
      return (
        <Badge variant="outline" className="font-mono text-[11px] text-amber-200">
          $ts · {obj.$ts}
        </Badge>
      );
    }
    if (typeof obj.$asset === "string") {
      const assetId = obj.$asset;
      return (
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="default" className="font-mono text-[11px]">
            $asset · {assetId}
          </Badge>
          {onEditAsset && (
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() => onEditAsset(fieldPath, assetId)}
            >
              <FileEdit className="size-3" />
              <span>Find &amp; Replace</span>
            </Button>
          )}
        </div>
      );
    }
    if (typeof obj.$dbRef === "string") {
      return (
        <Link
          to="/databases/$databaseId"
          params={{ databaseId: obj.$dbRef }}
          className="inline-flex items-center gap-1 rounded-full border border-sky-500/40 bg-sky-500/12 px-2.5 py-0.5 font-mono text-[11px] text-sky-200 hover:bg-sky-500/20"
        >
          $dbRef · {typeof obj.name === "string" ? obj.name : obj.$dbRef}
        </Link>
      );
    }
    if (typeof obj.$ref === "string") {
      return (
        <Badge variant="secondary" className="font-mono text-[11px]">
          $ref · {obj.$ref}
        </Badge>
      );
    }
  }
  return (
    <pre className="max-h-48 overflow-auto rounded-md border border-border/70 bg-background/80 p-2 font-mono text-[11px] leading-4.5 text-foreground/90">
      {JSON.stringify(value, null, 2)}
    </pre>
  );
}
