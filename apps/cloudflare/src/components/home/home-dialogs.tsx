import type { FormEvent } from "react";
import { FolderPlus, Loader2, Plus, Trash2 } from "lucide-react";
import type { DatabaseFolder, DatabaseTemplateInfo } from "@flamingo/protocol";
import type { ConsoleDatabaseItem } from "@/server/console-fns.ts";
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
import { SelectField } from "@/components/ui/select";

export function CreateDatabaseDialog({
  open,
  orgName,
  dbName,
  dbFolderId,
  dbTemplate,
  folders,
  templates,
  selectedTemplate,
  creating,
  error,
  onOpenChange,
  onDbNameChange,
  onDbFolderIdChange,
  onDbTemplateChange,
  onSubmit,
}: {
  open: boolean;
  orgName: string;
  dbName: string;
  dbFolderId: string;
  dbTemplate: string;
  folders: DatabaseFolder[];
  templates: DatabaseTemplateInfo[];
  selectedTemplate: DatabaseTemplateInfo | null;
  creating: boolean;
  error: string | null;
  onOpenChange: (open: boolean) => void;
  onDbNameChange: (value: string) => void;
  onDbFolderIdChange: (value: string) => void;
  onDbTemplateChange: (value: string) => void;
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
              placeholder={selectedTemplate?.title ?? "my-app"}
              required={!selectedTemplate}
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

          {templates.length > 0 && (
            <div className="space-y-1.5">
              <span className="block text-xs font-medium text-muted-foreground">Start from</span>
              <SelectField
                aria-label="Start from"
                value={dbTemplate}
                onValueChange={onDbTemplateChange}
                disabled={creating}
                options={[
                  { value: "", label: "Empty database" },
                  ...templates.map((t) => ({
                    value: `${t.orgId}/${t.databaseId}`,
                    label: `Template: ${t.title}`,
                  })),
                ]}
              />
              {selectedTemplate?.description && (
                <p className="text-xs leading-relaxed text-muted-foreground">
                  {selectedTemplate.description}
                </p>
              )}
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

export function CloneDatabaseDialog({
  cloningDb,
  cloneInput,
  saving,
  error,
  onClose,
  onCloneInputChange,
  onSubmit,
}: {
  cloningDb: ConsoleDatabaseItem | null;
  cloneInput: string;
  saving: boolean;
  error: string | null;
  onClose: () => void;
  onCloneInputChange: (value: string) => void;
  onSubmit: (e: FormEvent) => void;
}) {
  return (
    <Dialog
      open={cloningDb !== null}
      onOpenChange={(open) => {
        if (!open && !saving) onClose();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Clone database</DialogTitle>
          <DialogDescription>
            Copy <strong className="text-foreground">{cloningDb?.name}</strong>&rsquo;s rules,
            documents, files and extensions into a new database you own. Secrets and signed{" "}
            <code className="font-mono text-xs">$identity</code> values stay with the original.
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={onSubmit} className="space-y-4">
          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-muted-foreground">New database name</span>
            <Input
              value={cloneInput}
              onChange={(e) => onCloneInputChange(e.target.value)}
              maxLength={64}
              required
              disabled={saving}
              autoFocus
            />
          </label>

          {error && <Alert variant="destructive">{error}</Alert>}

          <DialogFooter>
            <DialogClose render={<Button variant="outline" disabled={saving} />}>Cancel</DialogClose>
            <Button type="submit" disabled={saving || !cloneInput.trim()}>
              {saving ? (
                <>
                  <Loader2 className="size-4 animate-spin" />
                  <span>Cloning…</span>
                </>
              ) : (
                <span>Clone database</span>
              )}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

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
