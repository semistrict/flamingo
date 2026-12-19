import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { Loader2, Play, RotateCcw, ShieldAlert, Sparkles, Terminal } from "lucide-react";
import { parseErrorEnvelope, type CodeExecuteResult, type CodeLogLine } from "@flamingo/protocol";
import type { ConsoleCodeExecuteResponse } from "@/api/console-databases-api.ts";
import { CopyButton } from "@/components/copy-button";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { Textarea } from "@/components/ui/textarea";
import { consoleApiError, type ConsoleApiError } from "@/lib/api-error.ts";
import { buildSessionHeaders } from "@/lib/session-headers.ts";

export interface CodeRunnerPanelProps {
  databaseId: string;
  sessionId?: string | null;
  initialCode?: string;
  code?: string;
  bindingNames: string[];
  bindingMethods?: Record<string, string[]>;
  onCodeChange?: (code: string) => void;
}

export const DEFAULT_CODE_RUNNER_SNIPPET = `export default async function (env) {
  // Runs as you in an isolated Worker sandbox (Security Rules enforced on env.DB)
  const { records } = await env.DB.query({ collection: "*", recursive: true, limit: 10 });
  console.log("caller:", env.CALLER.name ?? env.CALLER.uid, "records:", records.length);
  return {
    caller: env.CALLER,
    count: records.length,
    records: records.map((r) => ({ path: r.path, version: r.version })),
  };
}`;

const CALLER_SNIPPET = `export default async function (env) {
  return {
    caller: env.CALLER,
    bindings: Object.keys(env).filter((k) => k !== "DB" && k !== "CALLER"),
  };
}`;

export function buildBindingRunnerSnippet(name: string, method?: string): string {
  return method
    ? `export default async function (env) {\n  // Call env.${name}\n  return await env.${name}.${method}();\n}`
    : `export default async function (env) {\n  // Inspect env.${name}\n  return { binding: "${name}", caller: env.CALLER };\n}`;
}

function extractLogsFromErrorBody(body: unknown): CodeLogLine[] {
  const rawLogs = parseErrorEnvelope(body)?.details?.logs;
  if (!Array.isArray(rawLogs)) return [];
  return rawLogs.filter(
    (entry): entry is CodeLogLine =>
      Boolean(entry) && typeof entry === "object" && typeof (entry as CodeLogLine).level === "string" && typeof (entry as CodeLogLine).message === "string",
  );
}

function formatJsonOutput(value: unknown): string {
  if (value === undefined) return "null";
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

const LOG_LEVEL_CLASS: Record<CodeLogLine["level"], string> = {
  error: "border-rose-500/40 bg-rose-500/12 text-rose-700 dark:text-rose-200",
  warn: "border-amber-500/40 bg-amber-500/12 text-amber-700 dark:text-amber-200",
  debug: "border-border bg-muted text-muted-foreground",
  info: "border-sky-500/35 bg-sky-500/10 text-sky-700 dark:text-sky-200",
};

interface RunOutcome {
  ok: boolean;
  durationMs: number | null;
  result?: CodeExecuteResult;
  error?: ConsoleApiError;
  errorLogs?: CodeLogLine[];
}

export function CodeRunnerPanel({ databaseId, sessionId, initialCode, code: controlledCode, bindingNames, bindingMethods, onCodeChange }: CodeRunnerPanelProps) {
  const starterCode = initialCode ?? DEFAULT_CODE_RUNNER_SNIPPET;
  const [internalCode, setInternalCode] = useState(starterCode);
  const [running, setRunning] = useState(false);
  const [outcome, setOutcome] = useState<RunOutcome | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const currentCode = controlledCode !== undefined ? controlledCode : internalCode;

  const updateCode = useCallback(
    (next: string) => {
      if (controlledCode === undefined) setInternalCode(next);
      onCodeChange?.(next);
    },
    [controlledCode, onCodeChange],
  );

  useEffect(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    setRunning(false);
    setOutcome(null);
    return () => { abortRef.current?.abort(); abortRef.current = null; };
  }, [databaseId]);

  const runCode = useCallback(async () => {
    if (!currentCode.trim()) {
      setOutcome({
        ok: false,
        durationMs: null,
        error: { code: "INVALID_QUERY", message: "Code must not be empty.", hint: "Export a default async function accepting env, e.g. export default async function (env) { return env.CALLER; }" },
      });
      return;
    }

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const { signal } = controller;

    setRunning(true);
    const startedAt = performance.now();
    try {
      const res = await fetch(`/api/console/databases/${encodeURIComponent(databaseId)}/code/execute`, {
        method: "POST",
        signal,
        headers: buildSessionHeaders(sessionId, { "Content-Type": "application/json", Accept: "application/json" }),
        body: JSON.stringify({ code: currentCode }),
      });
      const body = await res.json().catch(() => ({}));
      if (signal.aborted) return;

      const elapsedMs = Math.max(0, Math.round(performance.now() - startedAt));
      if (!res.ok) {
        setOutcome({ ok: false, durationMs: elapsedMs, error: consoleApiError(body, res.status), errorLogs: extractLogsFromErrorBody(body) });
        return;
      }
      const data = body as ConsoleCodeExecuteResponse;
      setOutcome({ ok: true, durationMs: typeof data.durationMs === "number" ? data.durationMs : elapsedMs, result: data.result });
    } catch (err) {
      if (signal.aborted) return;
      setOutcome({
        ok: false,
        durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
        error: { code: null, message: err instanceof Error ? err.message : String(err), hint: null },
      });
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      if (!signal.aborted) setRunning(false);
    }
  }, [currentCode, databaseId, sessionId]);

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      if (!running) void runCode();
    }
  };

  const logs = outcome?.ok ? (outcome.result?.logs ?? []) : (outcome?.errorLogs ?? []);
  const droppedLogs = outcome?.ok ? (outcome.result?.droppedLogs ?? 0) : 0;
  const formattedResult = outcome?.ok ? formatJsonOutput(outcome.result?.result) : "";

  return (
    <Card className="min-w-0">
      <CardHeader className="flex-row flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <CardTitle className="flex flex-wrap items-center gap-2">
            <Terminal className="size-4 text-primary" />
            <span>Interactive Code &amp; Binding Runner</span>
            {running ? (
              <Badge variant="secondary"><Loader2 className="size-3 animate-spin" /> Running…</Badge>
            ) : outcome?.ok ? (
              <Badge variant="success">OK · {outcome.durationMs ?? 0}ms</Badge>
            ) : outcome && !outcome.ok ? (
              <Badge variant="destructive">
                <ShieldAlert className="size-3" />
                {outcome.error?.code ?? "ERROR"}{outcome.durationMs !== null ? ` · ${outcome.durationMs}ms` : ""}
              </Badge>
            ) : (
              <Badge variant="outline">Isolated sandbox · Rules enforced</Badge>
            )}
          </CardTitle>
          <CardDescription>
            Test stored <code className="font-mono text-xs">env.&lt;NAME&gt;</code> bindings and live{" "}
            <code className="font-mono text-xs">env.DB</code> queries as your signed-in user with Security Rules enforced.
          </CardDescription>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <Button type="button" size="sm" variant="outline" disabled={running} onClick={() => { updateCode(starterCode); setOutcome(null); }}>
            <RotateCcw className="size-3.5" /><span>Reset</span>
          </Button>
          <Button type="button" size="sm" disabled={running} onClick={() => void runCode()}>
            {running ? <Loader2 className="size-3.5 animate-spin" /> : <Play className="size-3.5" />}
            <span>{running ? "Running…" : "Run Code"}</span>
            <kbd className="hidden rounded border border-primary-foreground/30 bg-primary-foreground/15 px-1 py-0.5 font-mono text-[10px] leading-none sm:inline">⌘↵</kbd>
          </Button>
        </div>
      </CardHeader>

      <CardContent className="min-w-0 space-y-4">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="inline-flex items-center gap-1 pr-1 text-xs font-medium text-muted-foreground">
            <Sparkles className="size-3 text-primary" />Starters:
          </span>
          <Button type="button" size="xs" variant="outline" onClick={() => updateCode(DEFAULT_CODE_RUNNER_SNIPPET)}>
            <span className="font-mono">env.DB.query(...)</span>
          </Button>
          <Button type="button" size="xs" variant="outline" onClick={() => updateCode(CALLER_SNIPPET)}>
            <span className="font-mono">env.CALLER</span>
          </Button>
          {bindingNames.map((name) => (
            <Button key={name} type="button" size="xs" variant="outline" onClick={() => updateCode(buildBindingRunnerSnippet(name, bindingMethods?.[name]?.[0]))}>
              <span className="font-mono">env.{name}</span>
            </Button>
          ))}
        </div>

        <div className="space-y-1.5">
          <Textarea
            aria-label="TypeScript code to run"
            value={currentCode}
            onChange={(event) => updateCode(event.target.value)}
            onKeyDown={handleKeyDown}
            spellCheck={false}
            rows={10}
            className="min-h-44 resize-y bg-muted/35 font-mono text-xs leading-relaxed"
            placeholder="export default async function (env) { return await env.DB.query({ collection: '*', recursive: true, limit: 10 }); }"
          />
          <p className="text-[11px] text-muted-foreground">
            Export <code className="font-mono">default async function (env)</code>. Press{" "}
            <kbd className="rounded border border-border bg-muted px-1 py-0.5 font-mono text-[10px]">⌘Enter</kbd> or{" "}
            <kbd className="rounded border border-border bg-muted px-1 py-0.5 font-mono text-[10px]">Ctrl+Enter</kbd> to run.
          </p>
        </div>

        {outcome && (
          <>
            <Separator />
            <div className="min-w-0 space-y-3">
              {!outcome.ok && outcome.error && (
                <Alert variant="destructive">
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium">Execution failed</span>
                      {outcome.error.code && (
                        <code className="rounded border border-rose-500/35 bg-rose-500/15 px-1.5 py-0.5 font-mono text-[11px]">
                          {outcome.error.code}
                        </code>
                      )}
                    </div>
                    <p className="break-words font-mono text-xs">{outcome.error.message}</p>
                    {outcome.error.hint && <p className="text-xs opacity-90">Hint: {outcome.error.hint}</p>}
                  </div>
                </Alert>
              )}

              {outcome.ok && (
                <div className="min-w-0 space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-medium text-foreground">Return Value (JSON)</span>
                    <CopyButton value={formattedResult} label="Copy JSON" copiedLabel="Copied" />
                  </div>
                  <div className="min-w-0 overflow-hidden rounded-lg border border-border bg-muted/40">
                    <pre className="max-h-96 overflow-auto p-3.5 font-mono text-xs leading-relaxed text-foreground">
                      <code>{formattedResult}</code>
                    </pre>
                  </div>
                </div>
              )}

              {(logs.length > 0 || droppedLogs > 0) && (
                <div className="min-w-0 space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-medium text-foreground">
                      Console Output ({logs.length}{droppedLogs > 0 ? ` + ${droppedLogs} omitted` : ""})
                    </span>
                    <CopyButton value={logs.map((l) => `[${l.level}] ${l.message}`).join("\n")} label="Copy logs" copiedLabel="Copied" />
                  </div>
                  <div className="max-h-60 divide-y divide-border/60 overflow-auto rounded-lg border border-border bg-muted/30">
                    {logs.map((line, index) => (
                      <div key={`${index}-${line.level}`} className="flex items-start gap-2 px-3 py-1.5 font-mono text-xs">
                        <span className={`mt-0.5 shrink-0 rounded border px-1.5 py-0.25 text-[10px] font-semibold uppercase ${LOG_LEVEL_CLASS[line.level]}`}>
                          {line.level}
                        </span>
                        <span className="min-w-0 break-words whitespace-pre-wrap text-foreground">{line.message}</span>
                      </div>
                    ))}
                    {droppedLogs > 0 && (
                      <div className="px-3 py-1.5 text-[11px] text-muted-foreground">
                        {droppedLogs} additional console {droppedLogs === 1 ? "line" : "lines"} omitted.
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}
