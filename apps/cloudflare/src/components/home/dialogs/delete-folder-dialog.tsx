import { Loader2, Trash2 } from "lucide-react";
import type { DatabaseFolder } from "@flamingo/protocol";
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

export function DeleteFolderDialog({
  deletingFolder,
  databaseCount,
  confirming,
  onClose,
  onConfirm,
}: {
  deletingFolder: DatabaseFolder | null;
  databaseCount: number;
  confirming: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  return (
    <AlertDialog
      open={deletingFolder !== null}
      onOpenChange={(open) => {
        if (!open && !confirming) onClose();
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete folder &ldquo;{deletingFolder?.name}&rdquo;?</AlertDialogTitle>
          <AlertDialogDescription>
            {databaseCount === 0
              ? "This folder is empty and will be permanently removed."
              : `The ${databaseCount} ${databaseCount === 1 ? "database" : "databases"} inside will not be deleted—they will be moved back to Unfiled.`}
          </AlertDialogDescription>
        </AlertDialogHeader>

        <AlertDialogFooter>
          <AlertDialogCancel disabled={confirming}>Cancel</AlertDialogCancel>
          <Button variant="destructive" disabled={confirming} onClick={onConfirm}>
            {confirming ? (
              <>
                <Loader2 className="size-4 animate-spin" />
                <span>Deleting…</span>
              </>
            ) : (
              <>
                <Trash2 className="size-4" />
                <span>Delete folder</span>
              </>
            )}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
