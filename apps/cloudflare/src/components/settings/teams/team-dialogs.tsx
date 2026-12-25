import { useEffect, useState, type FormEvent } from "react";
import { Loader2, Plus, Trash2 } from "lucide-react";
import type { Team } from "@flamingo/protocol";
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
import { Switch } from "@/components/ui/switch";
import { toastManager } from "@/components/ui/toast";
import { saveTeamRequest } from "./team-api";
import { slugifyTeamName, TEAM_COLORS, type TeamDialogMode } from "./team-types";
import { withCleanup } from "@/lib/pending.ts";

export interface TeamFormDialogProps {
  orgName: string;
  dialogMode: TeamDialogMode;
  editingTeam: Team | null;
  sessionHeaders: Record<string, string>;
  runTracked: <T>(fn: () => Promise<T>) => Promise<T>;
  onClose: () => void;
  onSaved: (saved: Team, isEdit: boolean) => void;
}

export function TeamFormDialog({
  orgName,
  dialogMode,
  editingTeam,
  sessionHeaders,
  runTracked,
  onClose,
  onSaved,
}: TeamFormDialogProps) {
  const [nameInput, setNameInput] = useState("");
  const [slugInput, setSlugInput] = useState("");
  const [slugTouched, setSlugTouched] = useState(false);
  const [descriptionInput, setDescriptionInput] = useState("");
  const [colorInput, setColorInput] = useState("");
  const [externalInput, setExternalInput] = useState(false);
  const [savingTeam, setSavingTeam] = useState(false);
  const [teamFormError, setTeamFormError] = useState<string | null>(null);

  useEffect(() => {
    if (dialogMode === "edit" && editingTeam) {
      setNameInput(editingTeam.name);
      setSlugInput(editingTeam.slug);
      setSlugTouched(true);
      setDescriptionInput(editingTeam.description ?? "");
      setColorInput(editingTeam.color ?? "");
      setExternalInput(Boolean(editingTeam.external));
      setTeamFormError(null);
    } else if (dialogMode === "create") {
      setNameInput("");
      setSlugInput("");
      setSlugTouched(false);
      setDescriptionInput("");
      setColorInput("");
      setExternalInput(false);
      setTeamFormError(null);
    }
  }, [dialogMode, editingTeam]);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!dialogMode || savingTeam) return;
    const trimmedName = nameInput.trim();
    const trimmedSlug = slugInput.trim().toLowerCase();
    if (!trimmedName || !trimmedSlug) {
      setTeamFormError("Team name and slug are required.");
      return;
    }

    setSavingTeam(true);
    setTeamFormError(null);
    await runTracked(async () => {
      await withCleanup(async () => {
        const isEdit = dialogMode === "edit" && Boolean(editingTeam);
        const result = await saveTeamRequest(
          isEdit && editingTeam ? editingTeam.id : null,
          {
            name: trimmedName,
            slug: trimmedSlug,
            description: descriptionInput.trim() || null,
            color: colorInput.trim() || null,
            external: externalInput,
          },
          sessionHeaders,
        );
        if (!result.ok) {
          setTeamFormError(result.error);
          return;
        }
        const saved = result.data;
        onSaved(saved, isEdit);
        toastManager.add({
          title: isEdit ? `Updated team "${saved.name}"` : `Created team "${saved.name}"`,
          description: `@${saved.slug}`,
          type: "success",
        });
      }, () => {
        setSavingTeam(false);
      });
    });
  }

  return (
    <Dialog
      open={dialogMode !== null}
      onOpenChange={(open) => {
        if (!open && !savingTeam) onClose();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{dialogMode === "edit" ? "Edit team" : "Create team"}</DialogTitle>
          <DialogDescription>
            {dialogMode === "edit"
              ? "Database role grants stay linked to this team's stable ID if you rename its slug."
              : `Create a team in ${orgName} to manage database access and Security Rules cleanly.`}
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-muted-foreground">Team name</span>
            <Input
              value={nameInput}
              onChange={(e) => {
                const val = e.target.value;
                setNameInput(val);
                if (dialogMode === "create" && !slugTouched) {
                  setSlugInput(slugifyTeamName(val));
                }
              }}
              placeholder="Engineering"
              maxLength={96}
              required
              disabled={savingTeam}
              autoFocus
            />
          </label>

          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-muted-foreground">Slug</span>
            <Input
              value={slugInput}
              onChange={(e) => {
                setSlugTouched(true);
                setSlugInput(e.target.value.toLowerCase());
              }}
              placeholder="engineering"
              pattern="[a-z0-9]+(?:-[a-z0-9]+)*"
              minLength={2}
              maxLength={48}
              required
              disabled={savingTeam}
              className="font-mono text-xs"
            />
            <span className="block text-[11px] text-muted-foreground">
              Lowercase letters, numbers, and hyphens. Used in Security Rules as{" "}
              <code className="font-mono">
                &apos;{slugInput || "engineering"}&apos; in request.auth.token.flamingo.teams
              </code>
              .
            </span>
          </label>

          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-muted-foreground">
              Description (optional)
            </span>
            <Input
              value={descriptionInput}
              onChange={(e) => setDescriptionInput(e.target.value)}
              placeholder="Core product & infrastructure engineers"
              maxLength={1024}
              disabled={savingTeam}
            />
          </label>

          <div className="space-y-1.5">
            <span className="block text-xs font-medium text-muted-foreground">Badge color</span>
            <div className="flex flex-wrap items-center gap-2">
              {TEAM_COLORS.map((swatch) => {
                const active = colorInput === swatch.value;
                return (
                  <button
                    key={swatch.label}
                    type="button"
                    disabled={savingTeam}
                    onClick={() => setColorInput(swatch.value)}
                    className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs transition-colors ${
                      active
                        ? "border-primary bg-primary/10 font-medium text-foreground"
                        : "border-border bg-background/60 text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    {swatch.value ? (
                      <span
                        aria-hidden="true"
                        className="size-2.5 rounded-full"
                        style={{ backgroundColor: swatch.value }}
                      />
                    ) : (
                      <span
                        aria-hidden="true"
                        className="size-2.5 rounded-full border border-muted-foreground/50"
                      />
                    )}
                    <span>{swatch.label}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="flex items-center justify-between gap-3 rounded-lg border border-border/80 bg-muted/20 px-3 py-2.5">
            <div className="space-y-0.5">
              <div className="text-xs font-medium text-foreground">External team</div>
              <div className="text-[11px] text-muted-foreground">
                Mark for contractors, partners, or external collaborator groups.
              </div>
            </div>
            <Switch
              checked={externalInput}
              onCheckedChange={setExternalInput}
              disabled={savingTeam}
              aria-label="External team"
            />
          </div>

          {teamFormError && <Alert variant="destructive">{teamFormError}</Alert>}

          <DialogFooter>
            <DialogClose render={<Button type="button" variant="outline" disabled={savingTeam} />}>
              Cancel
            </DialogClose>
            <Button type="submit" disabled={savingTeam || !nameInput.trim() || !slugInput.trim()}>
              {savingTeam ? (
                <>
                  <Loader2 className="size-4 animate-spin" />
                  <span>Saving…</span>
                </>
              ) : dialogMode === "edit" ? (
                <span>Save changes</span>
              ) : (
                <>
                  <Plus className="size-4" />
                  <span>Create team</span>
                </>
              )}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export interface DeleteTeamDialogProps {
  deleteTarget: Team | null;
  deletingTeam: boolean;
  onClose: () => void;
  onConfirm: () => void;
}

export function DeleteTeamDialog({
  deleteTarget,
  deletingTeam,
  onClose,
  onConfirm,
}: DeleteTeamDialogProps) {
  return (
    <AlertDialog
      open={deleteTarget !== null}
      onOpenChange={(open) => {
        if (!open && !deletingTeam) onClose();
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete team &ldquo;{deleteTarget?.name}&rdquo;?</AlertDialogTitle>
          <AlertDialogDescription>
            This permanently removes <strong className="text-foreground">{deleteTarget?.name}</strong>{" "}
            (<code className="font-mono text-xs">@{deleteTarget?.slug}</code>), clears all{" "}
            {deleteTarget?.memberCount ?? 0} team{" "}
            {(deleteTarget?.memberCount ?? 0) === 1 ? "membership" : "memberships"}, and revokes
            all database roles granted to this team.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={deletingTeam}>Cancel</AlertDialogCancel>
          <Button variant="destructive" disabled={deletingTeam} onClick={onConfirm}>
            {deletingTeam ? (
              <>
                <Loader2 className="size-4 animate-spin" />
                <span>Deleting…</span>
              </>
            ) : (
              <>
                <Trash2 className="size-4" />
                <span>Delete team</span>
              </>
            )}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
