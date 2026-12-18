import { useEffect, useState, type FormEvent } from "react";
import { useServerFn } from "@tanstack/react-start";
import { Loader2 } from "lucide-react";
import { DeleteDatabaseDialog } from "@/components/home/home-dialogs";
import type { InspectorCheckpoint } from "@/components/inspector/checkpoints-panel";
import { Alert } from "@/components/ui/alert";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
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
import { formatApiError } from "@/lib/api-error.ts";
import type { InspectorRecordItem } from "@/lib/inspector-records.ts";
import {
  createInspectorRecord,
  deleteInspectorRecord,
  rollbackInspectorCheckpoint,
} from "@/server/inspector-fns.ts";
import { formatJsonEditor } from "./inspector-types";

export function CreateRecordDialog({
  open,
  databaseId,
  initialCollection,
  onOpenChange,
  onCreated,
  onBusyChange,
}: {
  open: boolean;
  databaseId: string;
  initialCollection: string;
  onOpenChange: (open: boolean) => void;
  onCreated: (record: InspectorRecordItem) => Promise<void>;
  onBusyChange?: (busy: boolean) => void;
}) {
  const createRecordFn = useServerFn(createInspectorRecord);
  const [collection, setCollection] = useState(initialCollection);
  const [recordId, setRecordId] = useState("");
  const [dataJson, setDataJson] = useState('{\n  "title": "New item"\n}');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setCollection(initialCollection);
    setRecordId("");
    setDataJson('{\n  "title": "New item"\n}');
    setError(null);
  }, [open, initialCollection]);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!collection.trim() || saving) return;
    setSaving(true);
    onBusyChange?.(true);
    setError(null);
    try {
      const res = await createRecordFn({
        data: {
          databaseId,
          collection: collection.trim(),
          id: recordId.trim() || undefined,
          dataJson,
        },
      });
      if (!res.ok) {
        setError(res.error);
        return;
      }
      onOpenChange(false);
      toastManager.add({ title: `Created ${res.record.path}`, type: "success" });
      await onCreated(res.record);
    } finally {
      setSaving(false);
      onBusyChange?.(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !saving && onOpenChange(next)}>
      <DialogContent className="w-[min(94vw,620px)]">
        <DialogHeader>
          <DialogTitle>Create Record</DialogTitle>
          <DialogDescription>
            Insert a JSON document into any collection (or nested collection path).
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={handleSubmit} className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <label className="text-xs font-medium text-muted-foreground">Collection</label>
              <Input
                value={collection}
                onChange={(e) => setCollection(e.target.value)}
                placeholder="tasks"
                required
              />
            </div>
            <div className="space-y-1">
              <label className="text-xs font-medium text-muted-foreground">
                Record ID (optional)
              </label>
              <Input
                value={recordId}
                onChange={(e) => setRecordId(e.target.value)}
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
                onClick={() => formatJsonEditor(dataJson, setDataJson, (m) => setError(m || null))}
              >
                Format JSON
              </Button>
            </div>
            <Textarea value={dataJson} onChange={(e) => setDataJson(e.target.value)} rows={10} />
          </div>
          {error && <Alert variant="destructive">{error}</Alert>}
          <DialogFooter>
            <DialogClose render={<Button type="button" variant="outline" disabled={saving} />}>
              Cancel
            </DialogClose>
            <Button type="submit" disabled={saving}>
              {saving ? (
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
  );
}

export function DeleteRecordDialog({
  databaseId,
  target,
  onClose,
  onDeleted,
  onBusyChange,
}: {
  databaseId: string;
  target: InspectorRecordItem | null;
  onClose: () => void;
  onDeleted: (path: string) => Promise<void>;
  onBusyChange?: (busy: boolean) => void;
}) {
  const deleteRecordFn = useServerFn(deleteInspectorRecord);
  const [deleting, setDeleting] = useState(false);

  async function handleConfirm() {
    if (!target || deleting) return;
    setDeleting(true);
    onBusyChange?.(true);
    try {
      const res = await deleteRecordFn({
        data: { databaseId, path: target.path },
      });
      if (!res.ok) {
        toastManager.add({ title: "Delete failed", description: res.error, type: "error" });
        return;
      }
      toastManager.add({ title: `Deleted ${target.path}`, type: "success" });
      onClose();
      await onDeleted(target.path);
    } finally {
      setDeleting(false);
      onBusyChange?.(false);
    }
  }

  return (
    <AlertDialog open={target !== null} onOpenChange={(open) => !open && !deleting && onClose()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete record?</AlertDialogTitle>
          <AlertDialogDescription>
            Permanently delete <code className="font-mono text-xs">{target?.path}</code>? LiveQuery
            subscribers will receive a delete event immediately.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={deleting}>Cancel</AlertDialogCancel>
          <Button variant="destructive" disabled={deleting} onClick={() => void handleConfirm()}>
            {deleting ? (
              <>
                <Loader2 className="size-4 animate-spin" />
                <span>Deleting…</span>
              </>
            ) : (
              <span>Delete Record</span>
            )}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export function RollbackCheckpointDialog({
  databaseId,
  databaseName,
  target,
  onClose,
  onRolledBack,
}: {
  databaseId: string;
  databaseName: string;
  target: InspectorCheckpoint | null;
  onClose: () => void;
  onRolledBack: () => Promise<void>;
}) {
  const rollbackCheckpointFn = useServerFn(rollbackInspectorCheckpoint);
  const [rollingBack, setRollingBack] = useState(false);

  async function handleConfirm() {
    if (!target || rollingBack) return;
    setRollingBack(true);
    try {
      const res = await rollbackCheckpointFn({
        data: { databaseId, checkpointId: target.checkpointId },
      });
      if (!res.ok) {
        toastManager.add({ title: "Rollback failed", description: res.error, type: "error" });
        return;
      }
      toastManager.add({
        title: `Restored checkpoint ${target.checkpointId}`,
        type: "success",
      });
      onClose();
      await onRolledBack();
    } finally {
      setRollingBack(false);
    }
  }

  return (
    <AlertDialog
      open={target !== null}
      onOpenChange={(open) => !open && !rollingBack && onClose()}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Restore this checkpoint?</AlertDialogTitle>
          <AlertDialogDescription>
            Restore <strong className="text-foreground">{databaseName}</strong> to checkpoint{" "}
            <code className="font-mono text-xs">{target?.checkpointId}</code> (
            {target?.label || "unnamed"})? Changes made after this checkpoint will be reverted.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={rollingBack}>Cancel</AlertDialogCancel>
          <Button variant="destructive" disabled={rollingBack} onClick={() => void handleConfirm()}>
            {rollingBack ? (
              <>
                <Loader2 className="size-4 animate-spin" />
                <span>Restoring…</span>
              </>
            ) : (
              <span>Confirm Rollback</span>
            )}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export function InspectorDeleteDbDialog({
  open,
  databaseId,
  databaseName,
  sessionId,
  onClose,
  onDeleted,
  onBusyChange,
}: {
  open: boolean;
  databaseId: string;
  databaseName: string;
  sessionId?: string | null;
  onClose: () => void;
  onDeleted: () => void;
  onBusyChange?: (busy: boolean) => void;
}) {
  const [confirmInput, setConfirmInput] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setConfirmInput("");
    setError(null);
  }, [open]);

  async function handleConfirm() {
    if (deleting || confirmInput !== databaseName) return;
    setDeleting(true);
    onBusyChange?.(true);
    setError(null);
    const sessionHeaders: Record<string, string> = sessionId
      ? { "X-Flamingo-Session-Id": sessionId }
      : {};
    try {
      const res = await fetch(`/api/console/databases/${encodeURIComponent(databaseId)}`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json", ...sessionHeaders },
        body: JSON.stringify({ confirmDatabaseId: databaseId }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const msg = formatApiError(data, res.status);
        setError(msg);
        toastManager.add({ title: "Could not delete database", description: msg, type: "error" });
        return;
      }
      onClose();
      toastManager.add({ title: `Deleted database "${databaseName}"`, type: "success" });
      onDeleted();
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Network error";
      setError(msg);
      toastManager.add({ title: "Network error", description: msg, type: "error" });
    } finally {
      setDeleting(false);
      onBusyChange?.(false);
    }
  }

  return (
    <DeleteDatabaseDialog
      deletingDb={open ? { id: databaseId, name: databaseName } : null}
      confirmInput={confirmInput}
      deleting={deleting}
      error={error}
      onClose={() => {
        onClose();
        setConfirmInput("");
        setError(null);
      }}
      onConfirmInputChange={setConfirmInput}
      onConfirm={() => void handleConfirm()}
    />
  );
}
