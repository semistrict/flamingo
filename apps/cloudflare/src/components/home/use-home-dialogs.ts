import { useEffect, useState, type Dispatch, type FormEvent, type SetStateAction } from "react";
import type { SiteFolder, SiteMeta } from "@flamingo/protocol";
import type { ConsoleDatabaseItem } from "@/server/console-fns.ts";
import { PENDING_CONSOLE_ACTION_KEY } from "@/components/command-palette";
import { toastManager } from "@/components/ui/toast";
import {
  buildSessionHeaders,
  formatApiError,
  sortFolders,
  toConsoleItem,
  type ActiveSelection,
} from "@/components/home/home-helpers";
import { whilePending } from "@/lib/pending.ts";

export function useHomeDialogs(params: {
  selection: ActiveSelection;
  activeFolder: SiteFolder | null;
  sessionId?: string | null;
  setDatabases: Dispatch<SetStateAction<ConsoleDatabaseItem[]>>;
  setFolders: Dispatch<SetStateAction<SiteFolder[]>>;
  setNewDbIds: Dispatch<SetStateAction<Set<string>>>;
  setReferenceNowMs: Dispatch<SetStateAction<number>>;
  onSelect: (next: ActiveSelection, opts?: { replace?: boolean }) => void;
  onOpenDatabase: (databaseId: string) => void;
}) {
  const {
    selection,
    activeFolder,
    sessionId,
    setDatabases,
    setFolders,
    setNewDbIds,
    setReferenceNowMs,
    onSelect,
    onOpenDatabase,
  } = params;
  const sessionHeaders = buildSessionHeaders(sessionId);

  // Create Database modal state
  const [createOpen, setCreateOpen] = useState(false);
  const [dbName, setDbName] = useState("");
  const [dbFolderId, setDbFolderId] = useState("");
  const [templateName, setTemplateName] = useState("");
  const [creatingDb, setCreatingDb] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  // Create / Rename Folder modal state
  const [folderDialogMode, setFolderDialogMode] = useState<"create" | "rename" | null>(null);
  const [editingFolder, setEditingFolder] = useState<SiteFolder | null>(null);
  const [folderNameInput, setFolderNameInput] = useState("");
  const [savingFolder, setSavingFolder] = useState(false);
  const [folderError, setFolderError] = useState<string | null>(null);

  // Delete Folder confirmation state
  const [deletingFolder, setDeletingFolder] = useState<SiteFolder | null>(null);
  const [confirmingDeleteFolder, setConfirmingDeleteFolder] = useState(false);

  // Rename Database modal state
  const [renamingDb, setRenamingDb] = useState<ConsoleDatabaseItem | null>(null);
  const [renameDbInput, setRenameDbInput] = useState("");
  const [savingDbRename, setSavingDbRename] = useState(false);
  const [renameDbError, setRenameDbError] = useState<string | null>(null);

  // Delete Database confirmation state
  const [deletingDb, setDeletingDb] = useState<ConsoleDatabaseItem | null>(null);
  const [deleteDbConfirmInput, setDeleteDbConfirmInput] = useState("");
  const [deletingDatabase, setDeletingDatabase] = useState(false);
  const [deleteDbError, setDeleteDbError] = useState<string | null>(null);

  useEffect(() => {
    try {
      if (window.sessionStorage.getItem(PENDING_CONSOLE_ACTION_KEY) === "create-database") {
        window.sessionStorage.removeItem(PENDING_CONSOLE_ACTION_KEY);
        setDbName("");
        setDbFolderId("");
        setTemplateName("");
        setCreateError(null);
        setCreateOpen(true);
      }
    } catch {
      // Ignore storage failures.
    }
  }, []);

  function openCreateModal() {
    setDbName("");
    setDbFolderId(selection.kind === "folder" && activeFolder ? activeFolder.id : "");
    setTemplateName("");
    setCreateError(null);
    setCreateOpen(true);
  }

  function openCreateFolderModal() {
    setEditingFolder(null);
    setFolderNameInput("");
    setFolderError(null);
    setFolderDialogMode("create");
  }

  function openRenameFolderModal(folder: SiteFolder) {
    setEditingFolder(folder);
    setFolderNameInput(folder.name);
    setFolderError(null);
    setFolderDialogMode("rename");
  }

  function openRenameDbModal(db: ConsoleDatabaseItem) {
    setRenamingDb(db);
    setRenameDbInput(db.name);
    setRenameDbError(null);
  }

  function openDeleteDbDialog(db: ConsoleDatabaseItem) {
    setDeletingDb(db);
    setDeleteDbConfirmInput("");
    setDeleteDbError(null);
  }

  async function handleSaveDbRename(e: FormEvent) {
    e.preventDefault();
    const trimmed = renameDbInput.trim();
    if (!renamingDb || !trimmed || savingDbRename) return;
    if (trimmed === renamingDb.name) {
      setRenamingDb(null);
      return;
    }

    setRenameDbError(null);
    await whilePending(setSavingDbRename, async () => {
      try {
        const res = await fetch(`/api/console/sites/${encodeURIComponent(renamingDb.id)}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json", ...sessionHeaders },
          body: JSON.stringify({ name: trimmed }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          setRenameDbError(formatApiError(data, res.status));
          return;
        }
        const updated = data as { id: string; name: string };
        setDatabases((prev) =>
          prev.map((d) => (d.id === updated.id ? { ...d, name: updated.name } : d)),
        );
        setRenamingDb(null);
        toastManager.add({ title: `Renamed site to "${updated.name}"`, type: "success" });
      } catch (err) {
        setRenameDbError(err instanceof Error ? err.message : "Network error");
      }
    });
  }

  async function handleConfirmDeleteDatabase() {
    if (!deletingDb || deletingDatabase) return;
    if (deleteDbConfirmInput !== deletingDb.name) return;
    const target = deletingDb;
    setDeleteDbError(null);
    await whilePending(setDeletingDatabase, async () => {
      try {
        const res = await fetch(`/api/console/sites/${encodeURIComponent(target.id)}`, {
          method: "DELETE",
          headers: { "Content-Type": "application/json", ...sessionHeaders },
          body: JSON.stringify({ confirmSiteId: target.id }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          const msg = formatApiError(data, res.status);
          setDeleteDbError(msg);
          toastManager.add({ title: "Could not delete site", description: msg, type: "error" });
          return;
        }
        setDatabases((prev) => prev.filter((item) => item.id !== target.id));
        setDeletingDb(null);
        setDeleteDbConfirmInput("");
        toastManager.add({
          title: `Deleted site "${target.name}"`,
          description: target.id,
          type: "success",
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Network error";
        setDeleteDbError(msg);
        toastManager.add({ title: "Network error", description: msg, type: "error" });
      }
    });
  }

  async function handleCreateDatabase(e: FormEvent) {
    e.preventDefault();
    const trimmed = dbName.trim();
    if ((!trimmed && !templateName) || creatingDb) return;

    setCreateError(null);
    await whilePending(setCreatingDb, async () => {
      try {
        const res = await fetch("/api/console/sites", {
          method: "POST",
          headers: { "Content-Type": "application/json", ...sessionHeaders },
          body: JSON.stringify({
            ...(trimmed ? { name: trimmed } : {}),
            ...(templateName ? { template: templateName } : {}),
            ...(dbFolderId ? { folderId: dbFolderId } : {}),
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          const msg = formatApiError(data, res.status);
          setCreateError(msg);
          toastManager.add({ title: "Site creation failed", description: msg, type: "error" });
          return;
        }
        const created = data as SiteMeta;
        setReferenceNowMs(Date.now());
        setDatabases((prev) => [toConsoleItem(created), ...prev]);
        setNewDbIds((prev) => new Set(prev).add(created.id));
        setCreateOpen(false);
        toastManager.add({
          title: `Created "${created.name}"`,
          description: created.id,
          type: "success",
        });
        onOpenDatabase(created.id);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Network error";
        setCreateError(msg);
        toastManager.add({ title: "Network error", description: msg, type: "error" });
      }
    });
  }

  async function handleSaveFolder(e: FormEvent) {
    e.preventDefault();
    const trimmed = folderNameInput.trim();
    if (!trimmed || savingFolder || !folderDialogMode) return;

    setFolderError(null);
    await whilePending(setSavingFolder, async () => {
      try {
        const isRename = folderDialogMode === "rename" && editingFolder;
        const url = isRename
          ? `/api/console/folders/${encodeURIComponent(editingFolder.id)}`
          : "/api/console/folders";
        const res = await fetch(url, {
          method: isRename ? "PATCH" : "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: trimmed }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          const msg = formatApiError(data, res.status);
          setFolderError(msg);
          return;
        }
        const saved = data as SiteFolder;
        setFolders((prev) =>
          sortFolders(isRename ? prev.map((f) => (f.id === saved.id ? saved : f)) : [...prev, saved]),
        );
        setFolderDialogMode(null);
        setEditingFolder(null);
        toastManager.add({
          title: isRename ? `Renamed folder to "${saved.name}"` : `Created folder "${saved.name}"`,
          type: "success",
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Network error";
        setFolderError(msg);
      }
    });
  }

  async function handleConfirmDeleteFolder() {
    if (!deletingFolder || confirmingDeleteFolder) return;
    const target = deletingFolder;
    await whilePending(setConfirmingDeleteFolder, async () => {
      try {
        const res = await fetch(`/api/console/folders/${encodeURIComponent(target.id)}`, {
          method: "DELETE",
          headers: sessionHeaders,
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          toastManager.add({
            title: "Could not delete folder",
            description: formatApiError(data, res.status),
            type: "error",
          });
          return;
        }
        setFolders((prev) => prev.filter((f) => f.id !== target.id));
        setDatabases((prev) =>
          prev.map((db) => (db.folderId === target.id ? { ...db, folderId: null } : db)),
        );
        if (selection.kind === "folder" && selection.folderId === target.id) {
          onSelect({ kind: "magic", view: "databases" });
        }
        setDeletingFolder(null);
        toastManager.add({
          title: `Deleted folder "${target.name}"`,
          description: "Sites inside were moved to Unfiled.",
          type: "success",
        });
      } catch (err) {
        toastManager.add({
          title: "Network error",
          description: err instanceof Error ? err.message : "Network error",
          type: "error",
        });
      }
    });
  }

  return {
    isBusy:
      creatingDb || savingFolder || confirmingDeleteFolder || savingDbRename || deletingDatabase,
    openCreateModal,
    openCreateFolderModal,
    openRenameFolderModal,
    openRenameDbModal,
    openDeleteDbDialog,
    setDeletingFolder,
    createDialog: {
      open: createOpen,
      dbName,
      dbFolderId,
      templateName,
      creating: creatingDb,
      error: createError,
      onOpenChange: (open: boolean) => {
        if (!open && !creatingDb) setCreateOpen(false);
      },
      onDbNameChange: setDbName,
      onDbFolderIdChange: setDbFolderId,
      onTemplateNameChange: setTemplateName,
      onSubmit: handleCreateDatabase,
    },
    folderDialog: {
      mode: folderDialogMode,
      editingFolder,
      folderNameInput,
      saving: savingFolder,
      error: folderError,
      onClose: () => {
        setFolderDialogMode(null);
        setEditingFolder(null);
      },
      onFolderNameChange: setFolderNameInput,
      onSubmit: handleSaveFolder,
    },
    renameDialog: {
      renamingDb,
      renameInput: renameDbInput,
      saving: savingDbRename,
      error: renameDbError,
      onClose: () => setRenamingDb(null),
      onRenameInputChange: setRenameDbInput,
      onSubmit: handleSaveDbRename,
    },
    deleteFolderDialog: {
      deletingFolder,
      confirming: confirmingDeleteFolder,
      onClose: () => setDeletingFolder(null),
      onConfirm: () => void handleConfirmDeleteFolder(),
    },
    deleteDbDialog: {
      deletingDb,
      confirmInput: deleteDbConfirmInput,
      deleting: deletingDatabase,
      error: deleteDbError,
      onClose: () => {
        setDeletingDb(null);
        setDeleteDbConfirmInput("");
        setDeleteDbError(null);
      },
      onConfirmInputChange: setDeleteDbConfirmInput,
      onConfirm: () => void handleConfirmDeleteDatabase(),
    },
  };
}
