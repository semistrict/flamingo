import { useEffect, useMemo, useState, type FormEvent } from "react";
import { ExternalLink, Loader2 } from "lucide-react";
import {
  findProviderById,
  type PersonalConnectionCreateBody,
  type PersonalConnectionSummary,
  type ProviderId,
} from "@flamingo/protocol";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  PERSONAL_PROVIDERS,
  applyPresetToForm,
  createInitialFormState,
  validatePersonalConnectionForm,
  type PersonalConnectionFormState,
  type PlacementKind,
} from "./helpers";

interface AddPersonalConnectionDialogProps {
  open: boolean;
  rotatingTarget: PersonalConnectionSummary | null;
  busy: boolean;
  onOpenChange: (open: boolean) => void;
  onSave: (body: PersonalConnectionCreateBody) => Promise<void>;
}

export function AddPersonalConnectionDialog({
  open,
  rotatingTarget,
  busy,
  onOpenChange,
  onSave,
}: AddPersonalConnectionDialogProps) {
  const [form, setForm] = useState<PersonalConnectionFormState>(() =>
    createInitialFormState(rotatingTarget),
  );
  const [formError, setFormError] = useState("");

  useEffect(() => {
    if (!open) return;
    setForm(createInitialFormState(rotatingTarget));
    setFormError("");
  }, [open, rotatingTarget]);

  const selectedProvider = useMemo(() => findProviderById(form.preset), [form.preset]);
  const isCustomPreset = form.preset === "custom";

  function handlePresetChange(next: string | null) {
    if (!next) return;
    setForm((prev) => applyPresetToForm(next as ProviderId, prev));
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setFormError("");

    const parsed = validatePersonalConnectionForm(form);
    if ("error" in parsed) {
      setFormError(parsed.error);
      return;
    }

    try {
      await onSave(parsed.body);
      setForm((prev) => ({ ...prev, secret: "" }));
    } catch (err) {
      setFormError((err as Error).message);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => !busy && onOpenChange(nextOpen)}>
      <DialogContent className="w-[min(94vw,500px)]">
        <DialogHeader>
          <DialogTitle>
            {rotatingTarget
              ? `Rotate personal "${rotatingTarget.name}" token`
              : "Add personal token"}
          </DialogTitle>
          <DialogDescription>
            Encrypted and private to your account. Databases still require your explicit approval
            before using it.
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
          {!rotatingTarget && (
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-foreground">Provider</label>
              <Select value={form.preset} onValueChange={handlePresetChange}>
                <SelectTrigger>
                  <SelectValue placeholder="Choose a provider" />
                </SelectTrigger>
                <SelectContent>
                  {PERSONAL_PROVIDERS.map((p) => (
                    <SelectItem key={p.id} value={p.id}>
                      {p.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <label htmlFor="pc-name" className="text-xs font-medium text-foreground">
                Connection name
              </label>
              <Input
                id="pc-name"
                value={form.name}
                disabled={Boolean(rotatingTarget)}
                onChange={(e) => setForm((prev) => ({ ...prev, name: e.target.value }))}
                placeholder="github"
                autoComplete="off"
              />
            </div>
            <div className="space-y-1.5">
              <label htmlFor="pc-label" className="text-xs font-medium text-foreground">
                Display label (optional)
              </label>
              <Input
                id="pc-label"
                value={form.label}
                onChange={(e) => setForm((prev) => ({ ...prev, label: e.target.value }))}
                placeholder="Auto-detected if supported"
                autoComplete="off"
              />
            </div>
          </div>

          <div className="space-y-1.5">
            <label htmlFor="pc-hosts" className="text-xs font-medium text-foreground">
              Allowed HTTPS host(s)
            </label>
            <Input
              id="pc-hosts"
              value={form.hostsText}
              disabled={Boolean(rotatingTarget) || !isCustomPreset}
              onChange={(e) => setForm((prev) => ({ ...prev, hostsText: e.target.value }))}
              placeholder="api.example.com"
              autoComplete="off"
              className="font-mono text-xs"
            />
          </div>

          {isCustomPreset && !rotatingTarget && (
            <div className="space-y-3 rounded-lg border border-border bg-muted/25 p-3">
              <div className="space-y-1.5">
                <label className="text-xs font-medium text-foreground">Auth format</label>
                <Select
                  value={form.placementKind}
                  onValueChange={(v) =>
                    v && setForm((prev) => ({ ...prev, placementKind: v as PlacementKind }))
                  }
                >
                  <SelectTrigger size="sm">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="bearer">Bearer token (Authorization)</SelectItem>
                    <SelectItem value="header">Custom header</SelectItem>
                    <SelectItem value="basic">HTTP Basic (user:pass)</SelectItem>
                    <SelectItem value="query">Query parameter</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              {(form.placementKind === "header" || form.placementKind === "query") && (
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div className="space-y-1">
                    <label htmlFor="pc-field" className="text-xs font-medium text-foreground">
                      {form.placementKind === "header" ? "Header name" : "Query param"}
                    </label>
                    <Input
                      id="pc-field"
                      value={form.field}
                      onChange={(e) => setForm((prev) => ({ ...prev, field: e.target.value }))}
                      placeholder={form.placementKind === "header" ? "X-API-Key" : "api_key"}
                      className="font-mono text-xs"
                    />
                  </div>
                  <div className="space-y-1">
                    <label htmlFor="pc-prefix" className="text-xs font-medium text-foreground">
                      Prefix (optional)
                    </label>
                    <Input
                      id="pc-prefix"
                      value={form.valuePrefix}
                      onChange={(e) =>
                        setForm((prev) => ({ ...prev, valuePrefix: e.target.value }))
                      }
                      placeholder="Bearer "
                      className="font-mono text-xs"
                    />
                  </div>
                </div>
              )}
            </div>
          )}

          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor="pc-secret" className="text-xs font-medium text-foreground">
                {selectedProvider?.service?.label ?? "Personal token / API key"}
              </label>
              {selectedProvider?.setup.service && (
                <a
                  href={selectedProvider.setup.service}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
                >
                  <span>Create token</span>
                  <ExternalLink className="size-3" />
                </a>
              )}
            </div>
            <Input
              id="pc-secret"
              type="password"
              value={form.secret}
              onChange={(e) => setForm((prev) => ({ ...prev, secret: e.target.value }))}
              placeholder={
                selectedProvider?.service?.secretPlaceholder ??
                "Paste your personal token or API key"
              }
              autoComplete="off"
              spellCheck={false}
              className="font-mono text-xs"
            />
          </div>

          {formError && (
            <div
              role="alert"
              className="rounded-lg border border-destructive/35 bg-destructive/10 px-3 py-2 text-xs text-destructive"
            >
              {formError}
            </div>
          )}

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </Button>
            <Button type="submit" disabled={busy}>
              {busy && <Loader2 className="size-3.5 animate-spin" />}
              <span>{rotatingTarget ? "Save new token" : "Verify & save"}</span>
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
