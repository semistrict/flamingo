import type { FormEvent } from "react";
import { Loader2 } from "lucide-react";
import type { ConsoleDatabaseItem } from "@/server/console-fns.ts";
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

export function RenameDatabaseDialog({
  renamingDb,
  renameInput,
  saving,
  error,
  onClose,
  onRenameInputChange,
  onSubmit,
}: {
  renamingDb: ConsoleDatabaseItem | null;
  renameInput: string;
  saving: boolean;
  error: string | null;
  onClose: () => void;
  onRenameInputChange: (value: string) => void;
  onSubmit: (e: FormEvent) => void;
}) {
  return (
    <Dialog
      open={renamingDb !== null}
      onOpenChange={(open) => {
        if (!open && !saving) onClose();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Rename database</DialogTitle>
          <DialogDescription>
            Update the display name for{" "}
            <strong className="text-foreground">{renamingDb?.name}</strong>. Its ID (
            <code className="font-mono text-xs">{renamingDb?.id}</code>) stays the same.
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={onSubmit} className="space-y-4">
          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-muted-foreground">Database name</span>
            <Input
              value={renameInput}
              onChange={(e) => onRenameInputChange(e.target.value)}
              maxLength={64}
              required
              disabled={saving}
              autoFocus
            />
          </label>

          {error && <Alert variant="destructive">{error}</Alert>}

          <DialogFooter>
            <DialogClose render={<Button variant="outline" disabled={saving} />}>Cancel</DialogClose>
            <Button type="submit" disabled={saving || !renameInput.trim()}>
              {saving ? (
                <>
                  <Loader2 className="size-4 animate-spin" />
                  <span>Saving…</span>
                </>
              ) : (
                <span>Rename database</span>
              )}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
