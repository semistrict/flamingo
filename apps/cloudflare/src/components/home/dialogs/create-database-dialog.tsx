import type { FormEvent } from "react";
import { Loader2, Plus } from "lucide-react";
import type { SiteFolder, SiteTemplate } from "@flamingo/protocol";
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
  templateName,
  templates,
  folders,
  creating,
  error,
  onOpenChange,
  onDbNameChange,
  onDbFolderIdChange,
  onTemplateNameChange,
  onSubmit,
}: {
  open: boolean;
  orgName: string;
  dbName: string;
  dbFolderId: string;
  /** The template to start from; empty for a blank site. */
  templateName: string;
  templates: SiteTemplate[];
  folders: SiteFolder[];
  creating: boolean;
  error: string | null;
  onOpenChange: (open: boolean) => void;
  onDbNameChange: (value: string) => void;
  onDbFolderIdChange: (value: string) => void;
  onTemplateNameChange: (value: string) => void;
  onSubmit: (e: FormEvent) => void;
}) {
  const template = templates.find(({ name }) => name === templateName);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>New site</DialogTitle>
          <DialogDescription>
            Provision an isolated site and database in{" "}
            <strong className="text-foreground">{orgName}</strong>.
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={onSubmit} className="space-y-4">
          {templates.length > 0 && (
            <div className="space-y-1.5">
              <span className="block text-xs font-medium text-muted-foreground">Start from</span>
              <SelectField
                aria-label="Start from"
                value={templateName}
                onValueChange={onTemplateNameChange}
                disabled={creating}
                options={[
                  { value: "", label: "Blank site" },
                  ...templates.map(({ name, title }) => ({ value: name, label: title })),
                ]}
              />
              {template && (
                <p className="text-xs text-muted-foreground">{template.description}</p>
              )}
            </div>
          )}

          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-muted-foreground">Name</span>
            <Input
              value={dbName}
              onChange={(e) => onDbNameChange(e.target.value)}
              placeholder={template?.title ?? "my-app"}
              required={!template}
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
                  <span>Create site</span>
                </>
              )}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
