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
            documents, and files into a new database you own. Secrets and signed{" "}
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
