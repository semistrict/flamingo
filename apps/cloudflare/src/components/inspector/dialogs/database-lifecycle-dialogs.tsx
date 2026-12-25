import { useEffect, useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import { Loader2 } from "lucide-react";
import { DeleteDatabaseDialog } from "@/components/home/home-dialogs";
import type { InspectorCheckpoint } from "@/components/inspector/checkpoints-panel";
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
import { toastManager } from "@/components/ui/toast";
import { formatApiError } from "@/lib/api-error.ts";
import { rollbackInspectorCheckpoint } from "@/server/inspector-fns.ts";
import { whilePending, withCleanup } from "@/lib/pending.ts";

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
    await whilePending(setRollingBack, async () => {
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
    });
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
    await withCleanup(async () => {
      try {
        const res = await fetch(`/api/console/sites/${encodeURIComponent(databaseId)}`, {
          method: "DELETE",
          headers: { "Content-Type": "application/json", ...sessionHeaders },
          body: JSON.stringify({ confirmSiteId: databaseId }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          const msg = formatApiError(data, res.status);
          setError(msg);
          toastManager.add({ title: "Could not delete site", description: msg, type: "error" });
          return;
        }
        onClose();
        toastManager.add({ title: `Deleted site "${databaseName}"`, type: "success" });
        onDeleted();
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Network error";
        setError(msg);
        toastManager.add({ title: "Network error", description: msg, type: "error" });
      }
    }, () => {
      setDeleting(false);
      onBusyChange?.(false);
    });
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
