import type { FormEvent } from "react";
import { Loader2, Plus } from "lucide-react";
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
import { SelectField } from "@/components/ui/select";

export function CreateDatabaseDialog({
  open,
  orgName,
  dbName,
  dbFolderId,
  folders,
  creating,
  error,
  onOpenChange,
  onDbNameChange,
  onDbFolderIdChange,
  onSubmit,
}: {
  open: boolean;
  orgName: string;
  dbName: string;
  dbFolderId: string;
  folders: DatabaseFolder[];
  creating: boolean;
  error: string | null;
  onOpenChange: (open: boolean) => void;
  onDbNameChange: (value: string) => void;
  onDbFolderIdChange: (value: string) => void;
  onSubmit: (e: FormEvent) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>New database</DialogTitle>
          <DialogDescription>
            Provision an isolated database in{" "}
            <strong className="text-foreground">{orgName}</strong>.
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={onSubmit} className="space-y-4">
          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-muted-foreground">Name</span>
            <Input
              value={dbName}
              onChange={(e) => onDbNameChange(e.target.value)}
              placeholder="my-app"
              required
              disabled={creating}
              autoFocus
            />
          </label>

          {folders.length > 0 && (
            <div className="space-y-1.5">
              <span className="block text-xs font-medium text-muted-foreground">Folder</span>
              <SelectField
                aria-label="Folder"
                value={dbFolderId}
                onValueChange={onDbFolderIdChange}
                disabled={creating}
                options={[
                  { value: "", label: "Unfiled" },
                  ...folders.map((f) => ({ value: f.id, label: f.name })),
                ]}
              />
            </div>
          )}

          {error && <Alert variant="destructive">{error}</Alert>}

          <DialogFooter>
            <DialogClose render={<Button variant="outline" disabled={creating} />}>
              Cancel
            </DialogClose>
            <Button type="submit" disabled={creating}>
              {creating ? (
                <>
                  <Loader2 className="size-4 animate-spin" />
                  <span>Creating…</span>
                </>
              ) : (
                <>
                  <Plus className="size-4" />
                  <span>Create database</span>
                </>
              )}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
