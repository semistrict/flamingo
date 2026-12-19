import type { FormEvent } from "react";
import { Loader2, Trash2 } from "lucide-react";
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
import { Input } from "@/components/ui/input";

export function DeleteDatabaseDialog({
  deletingDb,
  confirmInput,
  deleting,
  error,
  onClose,
  onConfirmInputChange,
  onConfirm,
}: {
  deletingDb: { id: string; name: string } | null;
  confirmInput: string;
  deleting: boolean;
  error: string | null;
  onClose: () => void;
  onConfirmInputChange: (value: string) => void;
  onConfirm: () => void;
}) {
  const matchesName = deletingDb !== null && confirmInput === deletingDb.name;

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (matchesName && !deleting) {
      onConfirm();
    }
  }

  return (
    <AlertDialog
      open={deletingDb !== null}
      onOpenChange={(open) => {
        if (!open && !deleting) onClose();
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete database &ldquo;{deletingDb?.name}&rdquo;?</AlertDialogTitle>
          <AlertDialogDescription>
            This permanently deletes{" "}
            <strong className="text-foreground">{deletingDb?.name}</strong> (
            <code className="font-mono text-xs">{deletingDb?.id}</code>) along with all of its
            records, Security Rules, hosted pages, assets, checkpoints, and role grants. This
            action cannot be undone.
          </AlertDialogDescription>
        </AlertDialogHeader>

        <form onSubmit={handleSubmit} className="space-y-3">
          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-muted-foreground">
              Type <strong className="font-semibold text-foreground">{deletingDb?.name}</strong> to
              confirm
            </span>
            <Input
              value={confirmInput}
              onChange={(e) => onConfirmInputChange(e.target.value)}
              placeholder={deletingDb?.name ?? ""}
              disabled={deleting}
              autoComplete="off"
              autoFocus
            />
          </label>

          {error && <Alert variant="destructive">{error}</Alert>}

          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting}>Cancel</AlertDialogCancel>
            <Button
              type="submit"
              variant="destructive"
              disabled={deleting || !matchesName}
            >
              {deleting ? (
                <>
                  <Loader2 className="size-4 animate-spin" />
                  <span>Deleting…</span>
                </>
              ) : (
                <>
                  <Trash2 className="size-4" />
                  <span>Delete database</span>
                </>
              )}
            </Button>
          </AlertDialogFooter>
        </form>
      </AlertDialogContent>
    </AlertDialog>
  );
}
