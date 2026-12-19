import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CalendarClock, Loader2, Save } from "lucide-react";
import {
  FORBIDDEN_SCHEDULE_METHODS,
  MAX_SCHEDULE_ARGS,
  MAX_SCHEDULE_ARGS_BYTES,
  SCHEDULE_METHOD_RE,
  SCHEDULE_PRESETS,
  computeNextRunAt,
  describeScheduleExpression,
  parseScheduleExpression,
  type BindingSchedule,
} from "@flamingo/protocol";
import type {
  ConsoleBindingInfo,
  ConsoleScheduleMutationResponse,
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
import { SelectField, type SelectOption } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { toastManager } from "@/components/ui/toast";
import { consoleApiError, type ConsoleApiError } from "@/lib/api-error.ts";
import { buildSessionHeaders } from "@/lib/session-headers.ts";

export interface ScheduleDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  databaseId: string;
  sessionId?: string | null;
  bindings: ConsoleBindingInfo[];
  schedule: BindingSchedule | null;
  onSaved: (schedule: BindingSchedule, created: boolean) => void;
}

const CUSTOM_PRESET_ID = "__custom__";
const utf8Encoder = new TextEncoder();

function formatUtcTimestamp(isoOrMs: string | number): string {
  const date = typeof isoOrMs === "number" ? new Date(isoOrMs) : new Date(isoOrMs);
  if (Number.isNaN(date.getTime())) return String(isoOrMs);
  return `${date.toISOString().replace("T", " ").slice(0, 16)} UTC`;
}

function findPresetIdForExpression(expr: string): string {
  const normalized = expr.trim().replace(/\s+/g, " ").toLowerCase();
  const matched = SCHEDULE_PRESETS.find((p) => p.expression.toLowerCase() === normalized);
  return matched ? matched.id : CUSTOM_PRESET_ID;
}

function parseArgsText(raw: string): { ok: true; value: unknown[] } | { ok: false; message: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    return {
      ok: false,
      message: `Invalid JSON: ${err instanceof Error ? err.message : "malformed array"}`,
    };
  }
  if (!Array.isArray(parsed)) {
    return { ok: false, message: "Arguments must be a JSON array (e.g. [] or [\"daily\", 10])." };
  }
  if (parsed.length > MAX_SCHEDULE_ARGS) {
    return { ok: false, message: `Arguments cannot exceed ${MAX_SCHEDULE_ARGS} items.` };
  }
  if (utf8Encoder.encode(JSON.stringify(parsed)).byteLength > MAX_SCHEDULE_ARGS_BYTES) {
    return {
      ok: false,
      message: `Serialized arguments must not exceed ${MAX_SCHEDULE_ARGS_BYTES / 1024} KiB.`,
    };
  }
  return { ok: true, value: parsed };
}

export function ScheduleDialog({
  open,
  onOpenChange,
  databaseId,
  sessionId,
  bindings,
  schedule,
  onSaved,
}: ScheduleDialogProps) {
  const isEdit = schedule !== null;
  const [name, setName] = useState("");
  const [bindingName, setBindingName] = useState("");
  const [method, setMethod] = useState("");
  const [presetId, setPresetId] = useState<string>(SCHEDULE_PRESETS[1]!.id);
  const [customExpr, setCustomExpr] = useState("*/15 * * * *");
  const [argsText, setArgsText] = useState("[]");
  const [enabled, setEnabled] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<ConsoleApiError | null>(null);
  const submittingRef = useRef(false);

  useEffect(() => {
    if (!open) return;
    if (schedule) {
      setName(schedule.name);
      setBindingName(schedule.bindingName);
      setMethod(schedule.method);
      const matchedPreset = findPresetIdForExpression(schedule.schedule);
      setPresetId(matchedPreset);
      setCustomExpr(matchedPreset === CUSTOM_PRESET_ID ? schedule.schedule : "*/15 * * * *");
      setArgsText(schedule.args.length > 0 ? JSON.stringify(schedule.args, null, 2) : "[]");
      setEnabled(schedule.enabled);
    } else {
      const firstBinding = bindings[0];
      setName("");
      setBindingName(firstBinding?.name ?? "");
      setMethod(firstBinding?.methods[0] ?? "");
      setPresetId(SCHEDULE_PRESETS[1]!.id);
      setCustomExpr("*/15 * * * *");
      setArgsText("[]");
      setEnabled(true);
    }
    setSaveError(null);
  }, [open, schedule, bindings]);

  const bindingOptions = useMemo<SelectOption[]>(() => {
    const opts = bindings.map((b) => ({
      value: b.name,
      label: `env.${b.name}`,
    }));
    if (bindingName && !opts.some((o) => o.value === bindingName)) {
      opts.unshift({ value: bindingName, label: `env.${bindingName} (missing)` });
    }
    return opts;
  }, [bindings, bindingName]);

  const selectedBinding = useMemo(
    () => bindings.find((b) => b.name === bindingName) ?? null,
    [bindings, bindingName],
  );

  const presetOptions = useMemo<SelectOption[]>(
    () => [
      ...SCHEDULE_PRESETS.map((p) => ({ value: p.id, label: p.label })),
      { value: CUSTOM_PRESET_ID, label: "Custom cron or interval…" },
    ],
    [],
  );

  const effectiveExpression = useMemo(() => {
    if (presetId === CUSTOM_PRESET_ID) return customExpr.trim();
    return SCHEDULE_PRESETS.find((p) => p.id === presetId)?.expression ?? "every 15m";
  }, [presetId, customExpr]);

  const schedulePreview = useMemo(() => {
    if (!effectiveExpression) {
      return { ok: false as const, error: "Enter a schedule expression." };
    }
    try {
      const parsed = parseScheduleExpression(effectiveExpression);
      const label = describeScheduleExpression(parsed.normalized);
      const nextMs = computeNextRunAt(parsed.normalized, Date.now());
      return {
        ok: true as const,
        normalized: parsed.normalized,
        label,
        nextUtc: formatUtcTimestamp(nextMs),
      };
    } catch (err) {
      return {
        ok: false as const,
        error: err instanceof Error ? err.message : "Invalid schedule expression.",
      };
    }
  }, [effectiveExpression]);

  const argsCheck = useMemo(() => parseArgsText(argsText), [argsText]);

  const methodError = useMemo(() => {
    const trimmed = method.trim();
    if (!trimmed) return null;
    if (!SCHEDULE_METHOD_RE.test(trimmed)) {
      return "Method must be a valid JavaScript identifier (1–64 chars).";
    }
    if (FORBIDDEN_SCHEDULE_METHODS.has(trimmed)) {
      return "Method cannot be '__proto__', 'constructor', or 'prototype'.";
    }
    return null;
  }, [method]);

  const handleBindingChange = useCallback(
    (nextBindingName: string) => {
      setBindingName(nextBindingName);
      if (saveError) setSaveError(null);
      const nextBinding = bindings.find((b) => b.name === nextBindingName);
      if (nextBinding && nextBinding.methods.length > 0 && !nextBinding.methods.includes(method.trim())) {
        setMethod(nextBinding.methods[0]!);
      }
    },
    [bindings, method, saveError],
  );

  const handleSave = useCallback(async () => {
    if (submittingRef.current) return;
    const cleanName = name.trim();
    const cleanMethod = method.trim();
    if (!cleanName) {
      return setSaveError({
        code: "INVALID_QUERY",
        message: "Schedule name is required.",
        hint: "Give this automation a clear label like 'Hourly sync' or 'Daily digest'.",
      });
    }
    if (!bindingName) {
      return setSaveError({
        code: "INVALID_QUERY",
        message: "Select a stored binding to run.",
        hint: "Create a binding in flamingo:bindings first if none exist.",
      });
    }
    if (!cleanMethod || methodError) {
      return setSaveError({
        code: "INVALID_QUERY",
        message: methodError ?? "Method name is required.",
        hint: "Enter or pick a public method exported by the binding class.",
      });
    }
    if (!schedulePreview.ok) {
      return setSaveError({
        code: "INVALID_QUERY",
        message: schedulePreview.error,
        hint: "Use an interval like 'every 15m' or a 5-field UTC cron (>= 5 minutes apart).",
      });
    }
    if (!argsCheck.ok) {
      return setSaveError({
        code: "INVALID_QUERY",
        message: argsCheck.message,
        hint: "Leave as [] if the method takes no arguments.",
      });
    }

    submittingRef.current = true;
    setSaving(true);
    setSaveError(null);
    try {
      const endpoint = isEdit
        ? `/api/console/databases/${encodeURIComponent(databaseId)}/schedules/${encodeURIComponent(schedule.id)}`
        : `/api/console/databases/${encodeURIComponent(databaseId)}/schedules`;
      const res = await fetch(endpoint, {
        method: isEdit ? "PATCH" : "POST",
        headers: buildSessionHeaders(sessionId, {
          "Content-Type": "application/json",
          Accept: "application/json",
        }),
        body: JSON.stringify({
          name: cleanName,
          bindingName,
          method: cleanMethod,
          args: argsCheck.value,
          schedule: schedulePreview.normalized,
          enabled,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        setSaveError(consoleApiError(json, res.status));
        return;
      }
      const payload = json as Partial<ConsoleScheduleMutationResponse>;
      if (!payload.schedule) {
        setSaveError({
          code: null,
          message: "Server returned an unexpected schedule payload.",
          hint: "Refresh the schedules list to confirm your change.",
        });
        return;
      }
      toastManager.add({
        title: isEdit ? `Updated "${payload.schedule.name}"` : `Scheduled "${payload.schedule.name}"`,
        description: payload.schedule.enabled
          ? `${payload.schedule.scheduleLabel} · env.${payload.schedule.bindingName}.${payload.schedule.method}()`
          : `Saved paused schedule for env.${payload.schedule.bindingName}.${payload.schedule.method}().`,
        type: "success",
      });
      onSaved(payload.schedule, !isEdit);
      onOpenChange(false);
    } catch (err) {
      setSaveError({
        code: null,
        message: err instanceof Error ? err.message : "Network error while saving schedule.",
        hint: "Your form values are preserved. Retry when connected.",
      });
    } finally {
      submittingRef.current = false;
      setSaving(false);
    }
  }, [
    argsCheck,
    bindingName,
    databaseId,
    enabled,
    isEdit,
    method,
    methodError,
    name,
    onOpenChange,
    onSaved,
    schedule,
    schedulePreview,
    sessionId,
  ]);

  const canSubmit =
    !saving &&
    Boolean(name.trim()) &&
    Boolean(bindingName) &&
    Boolean(method.trim()) &&
    !methodError &&
    schedulePreview.ok &&
    argsCheck.ok;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!saving && !submittingRef.current) onOpenChange(next);
      }}
    >
      <DialogContent className="flex max-h-[92dvh] w-[min(96vw,38rem)] max-w-2xl flex-col gap-3 overflow-hidden p-4 sm:p-5">
        <DialogHeader className="shrink-0 pr-8">
          <div className="flex flex-wrap items-center gap-2">
            <DialogTitle className="flex items-center gap-2">
              <CalendarClock className="size-4 shrink-0 text-primary" />
              <span>{isEdit ? "Edit scheduled automation" : "New scheduled automation"}</span>
            </DialogTitle>
            {bindingName && method.trim() && (
              <Badge variant="outline" className="font-mono text-xs">
                env.{bindingName}.{method.trim()}()
              </Badge>
            )}
          </div>
          <DialogDescription className="text-xs">
            Invoke a stored binding method automatically inside an isolated worker on a UTC interval
            or 5-field cron schedule (minimum every 5 minutes).
          </DialogDescription>
        </DialogHeader>

        {saveError && (
          <Alert variant="destructive" className="max-h-36 shrink-0 overflow-y-auto">
            <div className="min-w-0 space-y-1">
              <p className="font-medium break-words">{saveError.message}</p>
              {saveError.hint && <p className="text-xs opacity-90">{saveError.hint}</p>}
            </div>
          </Alert>
        )}

        <div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto pr-0.5">
          <div className="space-y-1">
            <label htmlFor="schedule-name-input" className="text-xs font-medium text-foreground">
              Automation name
            </label>
            <Input
              id="schedule-name-input"
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                if (saveError) setSaveError(null);
              }}
              disabled={saving}
              maxLength={80}
              placeholder="e.g. Hourly metrics rollup"
              className="text-xs"
            />
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <label htmlFor="schedule-binding-select" className="text-xs font-medium text-foreground">
                Stored binding
              </label>
              <SelectField
                id="schedule-binding-select"
                aria-label="Stored binding"
                size="sm"
                value={bindingName}
                onValueChange={handleBindingChange}
                options={bindingOptions}
                placeholder="Select binding…"
                disabled={saving || bindingOptions.length === 0}
                className="font-mono text-xs"
              />
            </div>

            <div className="space-y-1">
              <label htmlFor="schedule-method-input" className="text-xs font-medium text-foreground">
                Method name
              </label>
              <Input
                id="schedule-method-input"
                value={method}
                onChange={(e) => {
                  setMethod(e.target.value);
                  if (saveError) setSaveError(null);
                }}
                disabled={saving}
                maxLength={64}
                spellCheck={false}
                placeholder="run"
                className="font-mono text-xs"
              />
              {methodError && <p className="text-[11px] text-destructive">{methodError}</p>}
            </div>
          </div>

          {selectedBinding && selectedBinding.methods.length > 0 && (
            <div className="space-y-1">
              <p className="text-[11px] text-muted-foreground">
                Public methods on <code className="font-mono text-foreground">env.{selectedBinding.name}</code>:
              </p>
              <div className="flex flex-wrap gap-1.5">
                {selectedBinding.methods.map((m) => (
                  <Button
                    key={m}
                    type="button"
                    size="xs"
                    variant={method.trim() === m ? "default" : "outline"}
                    disabled={saving}
                    onClick={() => {
                      setMethod(m);
                      if (saveError) setSaveError(null);
                    }}
                    className="font-mono text-[11px]"
                  >
                    {m}()
                  </Button>
                ))}
              </div>
            </div>
          )}

          <div className="space-y-2">
            <div className="space-y-1">
              <label htmlFor="schedule-cadence-select" className="text-xs font-medium text-foreground">
                Cadence (UTC)
              </label>
              <SelectField
                id="schedule-cadence-select"
                aria-label="Cadence preset"
                size="sm"
                value={presetId}
                onValueChange={(next) => {
                  setPresetId(next);
                  if (saveError) setSaveError(null);
                }}
                options={presetOptions}
                disabled={saving}
              />
            </div>

            {presetId === CUSTOM_PRESET_ID && (
              <div className="space-y-1">
                <label htmlFor="schedule-custom-expr" className="text-xs font-medium text-foreground">
                  Custom interval or 5-field UTC cron
                </label>
                <Input
                  id="schedule-custom-expr"
                  value={customExpr}
                  onChange={(e) => {
                    setCustomExpr(e.target.value);
                    if (saveError) setSaveError(null);
                  }}
                  disabled={saving}
                  spellCheck={false}
                  placeholder="*/15 * * * * or every 30m"
                  className="font-mono text-xs"
                />
                <p className="text-[11px] text-muted-foreground">
                  Format: <code className="font-mono">min hour dom mon dow</code> (UTC) or{" "}
                  <code className="font-mono">every 5m</code> / <code className="font-mono">every 6h</code> /{" "}
                  <code className="font-mono">every 1d</code>.
                </p>
              </div>
            )}

            <div className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs">
              {schedulePreview.ok ? (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium text-foreground">{schedulePreview.label}</span>
                  <span className="font-mono text-[11px] text-muted-foreground">
                    Next: {schedulePreview.nextUtc}
                  </span>
                </div>
              ) : (
                <p className="text-destructive">{schedulePreview.error}</p>
              )}
            </div>
          </div>

          <div className="space-y-1">
            <label htmlFor="schedule-args-textarea" className="text-xs font-medium text-foreground">
              Arguments (optional JSON array)
            </label>
            <Textarea
              id="schedule-args-textarea"
              value={argsText}
              onChange={(e) => {
                setArgsText(e.target.value);
                if (saveError) setSaveError(null);
              }}
              disabled={saving}
              rows={3}
              spellCheck={false}
              placeholder="[]"
              className="bg-background font-mono text-xs"
            />
            {!argsCheck.ok ? (
              <p className="text-[11px] text-destructive">{argsCheck.message}</p>
            ) : (
              <p className="text-[11px] text-muted-foreground">
                Passed spread to the method: <code className="font-mono">method(...args)</code> (up
                to {MAX_SCHEDULE_ARGS} items, {MAX_SCHEDULE_ARGS_BYTES / 1024} KiB max).
              </p>
            )}
          </div>

          <div className="flex items-center justify-between gap-3 rounded-lg border border-border bg-muted/25 px-3 py-2.5">
            <div className="min-w-0 space-y-0.5">
              <p className="text-xs font-medium text-foreground">Enabled</p>
              <p className="text-[11px] text-muted-foreground">
                Run automatically when due; failures notify database owners in Inbox.
              </p>
            </div>
            <Switch
              checked={enabled}
              onCheckedChange={(checked) => setEnabled(checked)}
              disabled={saving}
              aria-label="Enable schedule"
            />
          </div>
        </div>

        <DialogFooter className="shrink-0 justify-between pt-1">
          <span className="text-xs text-muted-foreground">
            Runs in an isolated worker with trusted binding DB access.
          </span>
          <div className="flex items-center gap-2">
            <DialogClose render={<Button type="button" variant="outline" disabled={saving} />}>
              Cancel
            </DialogClose>
            <Button type="button" disabled={!canSubmit} onClick={() => void handleSave()}>
              {saving ? <Loader2 className="size-4 animate-spin" /> : <Save className="size-4" />}
              <span>{saving ? "Saving…" : isEdit ? "Save Schedule" : "Create Schedule"}</span>
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
