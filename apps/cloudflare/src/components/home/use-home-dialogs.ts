import { useEffect, useState, type Dispatch, type FormEvent, type SetStateAction } from "react";
import {
  defaultCloneName,
  type ClonedDatabase,
  type DatabaseFolder,
  type DatabaseMeta,
  type DatabaseTemplateInfo,
} from "@flamingo/protocol";
import type { ConsoleDatabaseItem } from "@/server/console-fns.ts";
import { PENDING_CONSOLE_ACTION_KEY } from "@/components/command-palette";
import { toastManager } from "@/components/ui/toast";
import {
  buildSessionHeaders,
  formatApiError,
  sortFolders,
  templateId,
  toConsoleItem,
  type ActiveSelection,
} from "@/components/home/home-helpers";

export function useHomeDialogs(params: {
  templates: DatabaseTemplateInfo[];
  selection: ActiveSelection;
  activeFolder: DatabaseFolder | null;
  sessionId?: string | null;
  setDatabases: Dispatch<SetStateAction<ConsoleDatabaseItem[]>>;
  setFolders: Dispatch<SetStateAction<DatabaseFolder[]>>;
  setNewDbIds: Dispatch<SetStateAction<Set<string>>>;
  setReferenceNowMs: Dispatch<SetStateAction<number>>;
  onSelect: (next: ActiveSelection, opts?: { replace?: boolean }) => void;
}) {
  const {
    templates,
    selection,
    activeFolder,
    sessionId,
    setDatabases,
    setFolders,
    setNewDbIds,
    setReferenceNowMs,
    onSelect,
  } = params;
  const sessionHeaders = buildSessionHeaders(sessionId);

  // Create Database modal state
  const [createOpen, setCreateOpen] = useState(false);
  const [dbName, setDbName] = useState("");
  const [dbTemplate, setDbTemplate] = useState("");
  const [dbFolderId, setDbFolderId] = useState("");
  const [creatingDb, setCreatingDb] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  // Create / Rename Folder modal state
  const [folderDialogMode, setFolderDialogMode] = useState<"create" | "rename" | null>(null);
  const [editingFolder, setEditingFolder] = useState<DatabaseFolder | null>(null);
  const [folderNameInput, setFolderNameInput] = useState("");
  const [savingFolder, setSavingFolder] = useState(false);
  const [folderError, setFolderError] = useState<string | null>(null);

  // Delete Folder confirmation state
  const [deletingFolder, setDeletingFolder] = useState<DatabaseFolder | null>(null);
  const [confirmingDeleteFolder, setConfirmingDeleteFolder] = useState(false);

  // Rename Database modal state
  const [renamingDb, setRenamingDb] = useState<ConsoleDatabaseItem | null>(null);
  const [renameDbInput, setRenameDbInput] = useState("");
  const [savingDbRename, setSavingDbRename] = useState(false);
  const [renameDbError, setRenameDbError] = useState<string | null>(null);

  // Clone Database modal state
  const [cloningDb, setCloningDb] = useState<ConsoleDatabaseItem | null>(null);
  const [cloneDbInput, setCloneDbInput] = useState("");
  const [savingDbClone, setSavingDbClone] = useState(false);
  const [cloneDbError, setCloneDbError] = useState<string | null>(null);

  // Delete Database confirmation state
  const [deletingDb, setDeletingDb] = useState<ConsoleDatabaseItem | null>(null);
  const [deleteDbConfirmInput, setDeleteDbConfirmInput] = useState("");
  const [deletingDatabase, setDeletingDatabase] = useState(false);
  const [deleteDbError, setDeleteDbError] = useState<string | null>(null);

  const selectedTemplate = templates.find((t) => templateId(t) === dbTemplate) ?? null;

  useEffect(() => {
    try {
      if (window.sessionStorage.getItem(PENDING_CONSOLE_ACTION_KEY) === "create-database") {
        window.sessionStorage.removeItem(PENDING_CONSOLE_ACTION_KEY);
        setDbName("");
        setDbTemplate("");
        setDbFolderId("");
        setCreateError(null);
        setCreateOpen(true);
      }
    } catch {
      // Ignore storage failures.
    }
  }, []);

  function openCreateModal(presetTemplate = "") {
    setDbName("");
    setDbTemplate(presetTemplate);
    setDbFolderId(selection.kind === "folder" && activeFolder ? activeFolder.id : "");
    setCreateError(null);
    setCreateOpen(true);
  }

  function openCreateFolderModal() {
    setEditingFolder(null);
    setFolderNameInput("");
    setFolderError(null);
    setFolderDialogMode("create");
  }

  function openRenameFolderModal(folder: DatabaseFolder) {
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

  function openCloneDbModal(db: ConsoleDatabaseItem) {
    setCloningDb(db);
    setCloneDbInput(defaultCloneName(db.name));
    setCloneDbError(null);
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

    setSavingDbRename(true);
    setRenameDbError(null);
    try {
      const res = await fetch(`/api/console/databases/${encodeURIComponent(renamingDb.id)}`, {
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
      toastManager.add({ title: `Renamed database to "${updated.name}"`, type: "success" });
    } catch (err) {
      setRenameDbError(err instanceof Error ? err.message : "Network error");
    } finally {
      setSavingDbRename(false);
    }
  }

  async function handleConfirmDeleteDatabase() {
    if (!deletingDb || deletingDatabase) return;
    if (deleteDbConfirmInput !== deletingDb.name) return;
    const target = deletingDb;
    setDeletingDatabase(true);
    setDeleteDbError(null);
    try {
      const res = await fetch(`/api/console/databases/${encodeURIComponent(target.id)}`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json", ...sessionHeaders },
        body: JSON.stringify({ confirmDatabaseId: target.id }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const msg = formatApiError(data, res.status);
        setDeleteDbError(msg);
        toastManager.add({ title: "Could not delete database", description: msg, type: "error" });
        return;
      }
      setDatabases((prev) => prev.filter((item) => item.id !== target.id));
      setDeletingDb(null);
      setDeleteDbConfirmInput("");
      toastManager.add({
        title: `Deleted database "${target.name}"`,
        description: target.id,
        type: "success",
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Network error";
      setDeleteDbError(msg);
      toastManager.add({ title: "Network error", description: msg, type: "error" });
    } finally {
      setDeletingDatabase(false);
    }
  }

  async function handleCloneDatabase(e: FormEvent) {
    e.preventDefault();
    const trimmed = cloneDbInput.trim();
    if (!cloningDb || !trimmed || savingDbClone) return;

    setSavingDbClone(true);
    setCloneDbError(null);
    try {
      const res = await fetch(`/api/console/databases/${encodeURIComponent(cloningDb.id)}/clone`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...sessionHeaders },
        body: JSON.stringify({ name: trimmed }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setCloneDbError(formatApiError(data, res.status));
        return;
      }
      const { database, copied } = data as ClonedDatabase;
      setReferenceNowMs(Date.now());
      setDatabases((prev) => [toConsoleItem(database), ...prev]);
      setNewDbIds((prev) => new Set(prev).add(database.id));
      setCloningDb(null);
      toastManager.add({
        title: `Cloned "${cloningDb.name}" into "${database.name}"`,
        description: copied
          ? [
              `${copied.records} ${copied.records === 1 ? "document" : "documents"}, ${copied.assets} ${copied.assets === 1 ? "file" : "files"}`,
              copied.clearedIdentities > 0
                ? `${copied.clearedIdentities} signed $identity ${copied.clearedIdentities === 1 ? "value" : "values"} left out`
                : null,
            ]
              .filter(Boolean)
              .join(" · ")
          : database.id,
        type: "success",
      });
    } catch (err) {
      setCloneDbError(err instanceof Error ? err.message : "Network error");
    } finally {
      setSavingDbClone(false);
    }
  }

  async function handleCreateDatabase(e: FormEvent) {
    e.preventDefault();
    const template = templates.find((t) => templateId(t) === dbTemplate) ?? null;
    const trimmed = dbName.trim() || template?.title || "";
    if (!trimmed || creatingDb) return;

    setCreatingDb(true);
    setCreateError(null);
    try {
      const res = await fetch("/api/console/databases", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...sessionHeaders },
        body: JSON.stringify({
          name: trimmed,
          ...(template ? { template: templateId(template) } : {}),
          ...(dbFolderId ? { folderId: dbFolderId } : {}),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const msg = formatApiError(data, res.status);
        setCreateError(msg);
        toastManager.add({ title: "Database creation failed", description: msg, type: "error" });
        return;
      }
      const created = data as DatabaseMeta;
      setReferenceNowMs(Date.now());
      setDatabases((prev) => [toConsoleItem(created), ...prev]);
      setNewDbIds((prev) => new Set(prev).add(created.id));
      if (selection.kind === "magic") {
        if (selection.view === "templates") {
          onSelect({ kind: "magic", view: created.hasSite ? "sites" : "all" });
        } else if (!created.hasSite && selection.view === "sites") {
          onSelect({ kind: "magic", view: "all" });
        }
      }
      setCreateOpen(false);
      toastManager.add({
        title: `Created "${created.name}"`,
        description: created.id,
        type: "success",
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Network error";
      setCreateError(msg);
      toastManager.add({ title: "Network error", description: msg, type: "error" });
    } finally {
      setCreatingDb(false);
    }
  }

  async function handleSaveFolder(e: FormEvent) {
    e.preventDefault();
    const trimmed = folderNameInput.trim();
    if (!trimmed || savingFolder || !folderDialogMode) return;

    setSavingFolder(true);
    setFolderError(null);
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
      const saved = data as DatabaseFolder;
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
    } finally {
      setSavingFolder(false);
    }
  }

  async function handleConfirmDeleteFolder() {
    if (!deletingFolder || confirmingDeleteFolder) return;
    const target = deletingFolder;
    setConfirmingDeleteFolder(true);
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
        onSelect({ kind: "magic", view: "all" });
      }
      setDeletingFolder(null);
      toastManager.add({
        title: `Deleted folder "${target.name}"`,
        description: "Databases inside were moved to Unfiled.",
        type: "success",
      });
    } catch (err) {
      toastManager.add({
        title: "Network error",
        description: err instanceof Error ? err.message : "Network error",
        type: "error",
      });
    } finally {
      setConfirmingDeleteFolder(false);
    }
  }

  return {
    isBusy:
      creatingDb || savingFolder || confirmingDeleteFolder || savingDbRename || deletingDatabase,
    openCreateModal,
    openCreateFolderModal,
    openRenameFolderModal,
    openRenameDbModal,
    openCloneDbModal,
    openDeleteDbDialog,
    setDeletingFolder,
    createDialog: {
      open: createOpen,
      dbName,
      dbFolderId,
      dbTemplate,
      selectedTemplate,
      creating: creatingDb,
      error: createError,
      onOpenChange: (open: boolean) => {
        if (!open && !creatingDb) setCreateOpen(false);
      },
      onDbNameChange: setDbName,
      onDbFolderIdChange: setDbFolderId,
      onDbTemplateChange: setDbTemplate,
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
    cloneDialog: {
      cloningDb,
      cloneInput: cloneDbInput,
      saving: savingDbClone,
      error: cloneDbError,
      onClose: () => setCloningDb(null),
      onCloneInputChange: setCloneDbInput,
      onSubmit: handleCloneDatabase,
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
