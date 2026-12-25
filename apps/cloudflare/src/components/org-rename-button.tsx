import { useState, type FormEvent } from "react";
import { Loader2, Pencil } from "lucide-react";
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
import { toastManager } from "@/components/ui/toast";
import { whilePending } from "@/lib/pending.ts";

interface OrgRenameButtonProps {
  orgId: string;
  currentName: string;
  sessionId?: string | null;
  onRenamed: (nextName: string) => void;
}

/** Button + modal dialog for org admins to rename a Bouncer organization (including auto-created "Team" orgs). */
export function OrgRenameButton({ orgId, currentName, sessionId, onRenamed }: OrgRenameButtonProps) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState(currentName);
  const [saving, setSaving] = useState(false);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed || saving) return;
    await whilePending(setSaving, async () => {
      const res = await fetch(`/api/console/orgs/${encodeURIComponent(orgId)}`, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          ...(sessionId ? { "X-Flamingo-Session-Id": sessionId } : {}),
        },
        body: JSON.stringify({ name: trimmed }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        organization?: { name: string };
        error?: { message?: string };
      };
      if (!res.ok) {
        toastManager.add({
          title: "Failed to rename organization",
          description: data.error?.message ?? `Request failed (HTTP ${res.status})`,
          type: "error",
        });
        return;
      }
      const nextName = data.organization?.name ?? trimmed;
      onRenamed(nextName);
      setOpen(false);
      toastManager.add({ title: `Renamed organization to "${nextName}"`, type: "success" });
    });
  }

  return (
    <>
      <Button
        type="button"
        size="xs"
        variant="ghost"
        onClick={() => {
          setName(currentName);
          setOpen(true);
        }}
      >
        <Pencil className="size-3" />
        <span>Rename</span>
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <form onSubmit={handleSubmit} className="space-y-4">
            <DialogHeader>
              <DialogTitle>Rename Organization</DialogTitle>
              <DialogDescription>
                Choose a display name for your organization.
              </DialogDescription>
            </DialogHeader>
            <Input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Organization name"
              required
              disabled={saving}
            />
            <DialogFooter>
              <DialogClose render={<Button type="button" variant="outline" disabled={saving} />}>
                Cancel
              </DialogClose>
              <Button type="submit" disabled={saving}>
                {saving ? (
                  <>
                    <Loader2 className="size-4 animate-spin" />
                    <span>Saving…</span>
                  </>
                ) : (
                  <span>Save</span>
                )}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}
