import type { FormEvent } from "react";
import { FolderPlus, Loader2 } from "lucide-react";
import type { DatabaseFolder } from "@flamingo/protocol";
import { Alert } from "@/components/ui/alert";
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

export function FolderDialog({
  mode,
  orgName,
  editingFolder,
  folderNameInput,
  saving,
  error,
  onClose,
  onFolderNameChange,
  onSubmit,
}: {
  mode: "create" | "rename" | null;
  orgName: string;
  editingFolder: DatabaseFolder | null;
  folderNameInput: string;
  saving: boolean;
  error: string | null;
  onClose: () => void;
  onFolderNameChange: (value: string) => void;
  onSubmit: (e: FormEvent) => void;
}) {
  return (
    <Dialog
      open={mode !== null}
      onOpenChange={(open) => {
        if (!open && !saving) onClose();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{mode === "rename" ? "Rename folder" : "New folder"}</DialogTitle>
          <DialogDescription>
            {mode === "rename"
              ? `Rename "${editingFolder?.name ?? ""}" across ${orgName}.`
              : `Shared folders are visible to everyone in ${orgName}.`}
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={onSubmit} className="space-y-4">
          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-muted-foreground">Folder name</span>
            <Input
              value={folderNameInput}
              onChange={(e) => onFolderNameChange(e.target.value)}
              placeholder="Production"
              maxLength={64}
              required
              disabled={saving}
              autoFocus
            />
          </label>

          {error && <Alert variant="destructive">{error}</Alert>}

          <DialogFooter>
            <DialogClose render={<Button variant="outline" disabled={saving} />}>Cancel</DialogClose>
            <Button type="submit" disabled={saving || !folderNameInput.trim()}>
              {saving ? (
                <>
                  <Loader2 className="size-4 animate-spin" />
                  <span>Saving…</span>
                </>
              ) : mode === "rename" ? (
                <span>Rename folder</span>
              ) : (
                <>
                  <FolderPlus className="size-4" />
                  <span>Create folder</span>
                </>
              )}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
