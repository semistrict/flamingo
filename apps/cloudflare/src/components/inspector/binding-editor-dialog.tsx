import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Blocks, Loader2, Save } from "lucide-react";
import { BINDING_NAME_RE, RESERVED_ENV_NAMES } from "@flamingo/protocol";
import type {
  ConsoleBindingInfo,
  ConsoleBindingMutationResponse,
} from "@/api/console-databases/bindings-code.ts";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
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
import { Textarea } from "@/components/ui/textarea";
import { toastManager } from "@/components/ui/toast";
import { consoleApiError, type ConsoleApiError } from "@/lib/api-error.ts";
import { buildSessionHeaders } from "@/lib/session-headers.ts";

export interface BindingEditorDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  databaseId: string;
  binding: ConsoleBindingInfo | null;
  sessionId?: string | null;
  onSaved: (binding: ConsoleBindingInfo) => void;
}

const DEFAULT_BINDING_SOURCE = `export default class {
  async ping(): Promise<{ ok: boolean }> {
    return { ok: true };
  }
}`;

const textEncoder = new TextEncoder();

function formatByteSize(bytes: number): string {
  return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KiB`;
}

function validateBindingName(raw: string): ConsoleApiError | null {
  const name = raw.trim();
  if (!name) {
    return { code: "INVALID_QUERY", message: "Binding name is required.", hint: "Use UPPER_SNAKE_CASE (e.g. BILLING or TRACKER)." };
  }
  if (RESERVED_ENV_NAMES.has(name)) {
    return { code: "INVALID_QUERY", message: `'${name}' is a reserved env name.`, hint: "Choose another UPPER_SNAKE_CASE name; 'DB' and 'CALLER' are built in." };
  }
  if (!BINDING_NAME_RE.test(name)) {
    return { code: "INVALID_QUERY", message: `Invalid binding name '${name}'.`, hint: "Use UPPER_SNAKE_CASE: start with A–Z, followed by A–Z, 0–9, or '_' (max 64 chars)." };
  }
  return null;
}

export function BindingEditorDialog({
  open,
  onOpenChange,
  databaseId,
  binding,
  sessionId,
  onSaved,
}: BindingEditorDialogProps) {
  const isEdit = binding !== null;
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [source, setSource] = useState(DEFAULT_BINDING_SOURCE);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<ConsoleApiError | null>(null);
  const submittingRef = useRef(false);

  useEffect(() => {
    if (!open) return;
    setName(binding?.name ?? "");
    setDescription(binding?.description ?? "");
    setSource(binding?.source ?? DEFAULT_BINDING_SOURCE);
    setSaveError(null);
  }, [open, binding]);

  const effectiveName = isEdit ? binding.name : name.trim();
  const stats = useMemo(
    () => ({
      lines: source.length === 0 ? 0 : source.split("\n").length,
      bytes: textEncoder.encode(source).byteLength,
    }),
    [source],
  );

  const handleSave = useCallback(async () => {
    if (submittingRef.current) return;
    const nameError = isEdit ? null : validateBindingName(name);
    if (nameError) return setSaveError(nameError);
    if (!description.trim()) {
      return setSaveError({
        code: "INVALID_QUERY",
        message: "Binding description is required.",
        hint: "Describe what this binding provides to agents and hosted pages.",
      });
    }
    if (!source.trim()) {
      return setSaveError({
        code: "INVALID_QUERY",
        message: "Binding source must not be empty.",
        hint: "Export a default class with at least one public method.",
      });
    }

    submittingRef.current = true;
    setSaving(true);
    setSaveError(null);
    try {
      const res = await fetch(
        `/api/console/databases/${encodeURIComponent(databaseId)}/bindings/${encodeURIComponent(effectiveName)}`,
        {
          method: "PUT",
          headers: buildSessionHeaders(sessionId, {
            "Content-Type": "application/json",
            Accept: "application/json",
            ...(isEdit
              ? binding.version !== undefined
                ? { "If-Match": String(binding.version) }
                : {}
              : { "If-None-Match": "*" }),
          }),
          body: JSON.stringify({ description: description.trim(), source }),
        },
      );
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        setSaveError(consoleApiError(json, res.status));
        return;
      }
      const payload = json as Partial<ConsoleBindingMutationResponse>;
      if (!payload.binding) {
        setSaveError({
          code: null,
          message: "Server returned an unexpected binding payload.",
          hint: "Refresh the Bindings list to verify the saved module.",
        });
        return;
      }
      const saved = payload.binding;
      const warnCount = saved.typeWarnings.length;
      if (saved.inspectError) {
        toastManager.add({
          title: `Saved env.${saved.name} with compile warning`,
          description: saved.inspectError,
          type: "error",
        });
      } else {
        toastManager.add({
          title: payload.created ? `Created env.${saved.name}` : `Saved env.${saved.name}`,
          description:
            warnCount > 0
              ? `Compiled with ${warnCount} isolatedDeclarations ${warnCount === 1 ? "warning" : "warnings"}. Annotate parameter and return types for cleaner .d.ts output.`
              : `${saved.methods.length} public ${saved.methods.length === 1 ? "method" : "methods"} ready on env.${saved.name}.`,
          type: "success",
        });
      }
      onSaved(saved);
      onOpenChange(false);
    } catch (err) {
      setSaveError({
        code: null,
        message: err instanceof Error ? err.message : "Network error while saving binding.",
        hint: "Your draft is preserved. Retry when connected.",
      });
    } finally {
      submittingRef.current = false;
      setSaving(false);
    }
  }, [binding, databaseId, description, effectiveName, isEdit, name, onOpenChange, onSaved, sessionId, source]);

  function handleKeyDown(e: KeyboardEvent<HTMLElement>) {
    if ((e.metaKey || e.ctrlKey) && (e.key === "Enter" || e.key.toLowerCase() === "s")) {
      e.preventDefault();
      void handleSave();
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!saving && !submittingRef.current) onOpenChange(next); }}>
      <DialogContent
        onKeyDown={handleKeyDown}
        className="flex max-h-[92dvh] w-[min(96vw,52rem)] max-w-4xl flex-col gap-3 overflow-hidden p-4 sm:p-5"
      >
        <DialogHeader className="shrink-0 pr-8">
          <div className="flex flex-wrap items-center gap-2">
            <DialogTitle className="flex items-center gap-2">
              <Blocks className="size-4 shrink-0 text-primary" />
              <span>{isEdit ? "Edit stored binding" : "New stored binding"}</span>
            </DialogTitle>
            <Badge variant="outline" className="font-mono text-xs">
              env.{effectiveName || "NAME"}
            </Badge>
          </div>
          <DialogDescription className="text-xs">
            TypeScript modules stored in <code className="font-mono">flamingo:bindings</code> run in
            isolated workers. Press{" "}
            <kbd className="rounded border border-border bg-muted px-1 py-0.5 font-mono text-[10px]">⌘S</kbd>{" "}
            /{" "}
            <kbd className="rounded border border-border bg-muted px-1 py-0.5 font-mono text-[10px]">⌘↵</kbd>{" "}
            to compile and save.
          </DialogDescription>
        </DialogHeader>

        {saveError && (
          <Alert variant="destructive" className="max-h-40 shrink-0 overflow-y-auto">
            <div className="min-w-0 space-y-1">
              <p className="font-medium break-words whitespace-pre-wrap">{saveError.message}</p>
              {saveError.hint && <p className="text-xs opacity-90">{saveError.hint}</p>}
            </div>
          </Alert>
        )}

        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pr-0.5">
          {!isEdit && (
            <div className="space-y-1">
              <label htmlFor="binding-editor-name" className="text-xs font-medium text-foreground">
                Binding name
              </label>
              <Input
                id="binding-editor-name"
                value={name}
                onChange={(e) => { setName(e.target.value.toUpperCase()); if (saveError) setSaveError(null); }}
                disabled={saving}
                maxLength={64}
                spellCheck={false}
                autoCapitalize="characters"
                autoCorrect="off"
                placeholder="BILLING"
                className="font-mono text-xs"
              />
              <p className="text-[11px] text-muted-foreground">
                Use <code className="font-mono">UPPER_SNAKE_CASE</code> (e.g. <code className="font-mono">BILLING</code> or{" "}
                <code className="font-mono">TRACKER</code>). Exposed as{" "}
                <code className="font-mono text-foreground">env.{effectiveName || "NAME"}</code>.
              </p>
            </div>
          )}

          <div className="space-y-1">
            <label htmlFor="binding-editor-description" className="text-xs font-medium text-foreground">
              Description
            </label>
            <Input
              id="binding-editor-description"
              value={description}
              onChange={(e) => { setDescription(e.target.value); if (saveError) setSaveError(null); }}
              disabled={saving}
              maxLength={2_000}
              placeholder="Summarize what this binding offers to agents and pages…"
              className="text-xs"
            />
          </div>

          <div className="flex min-h-0 flex-1 flex-col space-y-1">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor="binding-editor-source" className="text-xs font-medium text-foreground">
                TypeScript source
              </label>
              <span className="font-mono text-[11px] text-muted-foreground">
                {stats.lines} {stats.lines === 1 ? "line" : "lines"} · {formatByteSize(stats.bytes)}
              </span>
            </div>
            <Textarea
              id="binding-editor-source"
              value={source}
              onChange={(e) => { setSource(e.target.value); if (saveError) setSaveError(null); }}
              disabled={saving}
              rows={14}
              spellCheck={false}
              autoCapitalize="none"
              autoCorrect="off"
              className="min-h-64 flex-1 resize-y bg-background font-mono text-xs leading-relaxed"
            />
          </div>
        </div>

        <DialogFooter className="shrink-0 justify-between pt-1">
          <span className="text-xs text-muted-foreground">
            {isEdit
              ? `Updates flamingo:bindings/${binding.name} and recompiles declarations.`
              : "Compiles with oxc and validates the default exported class on save."}
          </span>
          <div className="flex items-center gap-2">
            <DialogClose render={<Button type="button" variant="outline" disabled={saving} />}>Cancel</DialogClose>
            <Button
              type="button"
              disabled={saving || !effectiveName || !description.trim() || !source.trim()}
              onClick={() => void handleSave()}
            >
              {saving ? <Loader2 className="size-4 animate-spin" /> : <Save className="size-4" />}
              <span>{saving ? "Saving…" : isEdit ? "Save Binding" : "Create Binding"}</span>
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
