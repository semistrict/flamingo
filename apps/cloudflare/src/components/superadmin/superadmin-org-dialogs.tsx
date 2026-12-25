import { useEffect, useState, type FormEvent } from "react";
import { Loader2 } from "lucide-react";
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
import {
  formatApiError,
  parseDomainsCsv,
  type SuperadminOrgItem,
} from "./superadmin-orgs-shared";
import { whilePending } from "@/lib/pending.ts";

interface EditOrgDialogProps {
  org: SuperadminOrgItem | null;
  onClose: () => void;
  onUpdated: (updated: SuperadminOrgItem) => void;
}

export function EditOrgDialog({ org, onClose, onUpdated }: EditOrgDialogProps) {
  const [name, setName] = useState("");
  const [domains, setDomains] = useState("");
  const [autoJoin, setAutoJoin] = useState(true);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!org) return;
    setName(org.name);
    setDomains(org.domains.join(", "));
    setAutoJoin(org.auto_join_domains || (!org.auto_domain_org && org.domains.length === 0));
  }, [org]);

  async function handleSave(e: FormEvent) {
    e.preventDefault();
    if (!org || saving) return;
    const trimmedName = name.trim();
    if (!trimmedName) return;
    await whilePending(setSaving, async () => {
      const parsedDomains = parseDomainsCsv(domains);
      const preserveHiddenAutoDomain =
        org.auto_domain_org && org.domains.length === 0 && parsedDomains.length === 0;
      const patchPayload = preserveHiddenAutoDomain
        ? {
            name: trimmedName,
            auto_join_domains: autoJoin,
          }
        : {
            name: trimmedName,
            domains: parsedDomains,
            auto_join_domains: parsedDomains.length > 0 ? autoJoin : false,
          };
      const res = await fetch(
        `/v1/superadmin/bouncer/orgs/${encodeURIComponent(org.id)}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(patchPayload),
        },
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toastManager.add({
          title: "Failed to update organization",
          description: formatApiError(data, res.status),
          type: "error",
        });
        return;
      }
      const updated = (data as { organization: SuperadminOrgItem }).organization;
      onUpdated(updated);
      onClose();
      toastManager.add({
        title: `Updated "${updated.name}"`,
        description:
          updated.domains.length > 0 && updated.auto_join_domains
            ? `Auto-join enabled for ${updated.domains.join(", ")}`
            : "Domain auto-join settings saved.",
        type: "success",
      });
    });
  }

  return (
    <Dialog open={org !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <form onSubmit={handleSave} className="space-y-4">
          <DialogHeader>
            <DialogTitle>Edit Organization</DialogTitle>
            <DialogDescription>
              Configure display name and verified email domains that automatically join this
              organization on sign-in.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1">
              <label className="text-xs font-medium text-foreground">Name</label>
              <Input
                value={name}
                onChange={(e) => setName(e.target.value)}
                required
                disabled={saving}
              />
            </div>
            <div className="space-y-1">
              <label className="text-xs font-medium text-foreground">
                Domains (comma-separated)
              </label>
              <Input
                value={domains}
                onChange={(e) => setDomains(e.target.value)}
                placeholder="langchain.dev"
                disabled={saving}
              />
            </div>
            <label className="inline-flex items-center gap-2 text-xs text-muted-foreground">
              <input
                type="checkbox"
                checked={autoJoin}
                onChange={(e) => setAutoJoin(e.target.checked)}
                disabled={saving}
                className="rounded border-input"
              />
              <span>Auto-join anyone signing in from these domains</span>
            </label>
          </div>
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
  );
}

interface DeleteOrgDialogProps {
  org: SuperadminOrgItem | null;
  onClose: () => void;
  onDeleted: (deletedId: string) => void;
}

export function DeleteOrgDialog({ org, onClose, onDeleted }: DeleteOrgDialogProps) {
  const [deleting, setDeleting] = useState(false);

  async function handleConfirmDelete() {
    if (!org || deleting) return;
    await whilePending(setDeleting, async () => {
      const res = await fetch(
        `/v1/superadmin/bouncer/orgs/${encodeURIComponent(org.id)}`,
        { method: "DELETE" },
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toastManager.add({
          title: "Failed to delete organization",
          description: formatApiError(data, res.status),
          type: "error",
        });
        return;
      }
      onDeleted(org.id);
      toastManager.add({
        title: `Deleted "${org.name}"`,
        type: "success",
      });
      onClose();
    });
  }

  return (
    <Dialog
      open={org !== null}
      onOpenChange={(open) => !open && !deleting && onClose()}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Delete Organization</DialogTitle>
          <DialogDescription>
            Delete <strong>{org?.name}</strong> ({org?.id}) from Bouncer?
            Members will lose access to this organization in Bouncer.
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <DialogClose render={<Button type="button" variant="outline" disabled={deleting} />}>
            Cancel
          </DialogClose>
          <Button
            type="button"
            variant="destructive"
            disabled={deleting}
            onClick={() => void handleConfirmDelete()}
          >
            {deleting ? (
              <>
                <Loader2 className="size-4 animate-spin" />
                <span>Deleting…</span>
              </>
            ) : (
              <span>Delete</span>
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
