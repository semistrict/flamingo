import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Blocks,
  CheckCircle2,
  ChevronRight,
  Code2,
  FileCode2,
  Loader2,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  ShieldAlert,
  Terminal,
  Trash2,
} from "lucide-react";
import type {
  ConsoleBindingInfo,
  ConsoleDatabaseBindingsResponse,
} from "@/api/console-databases-api.ts";
import { CopyButton } from "@/components/copy-button";
import { BindingEditorDialog } from "@/components/inspector/binding-editor-dialog";
import {
  buildBindingRunnerSnippet,
  CodeRunnerPanel,
  DEFAULT_CODE_RUNNER_SNIPPET,
} from "@/components/inspector/code-runner-panel";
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
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { toastManager } from "@/components/ui/toast";
import { consoleApiError } from "@/lib/api-error.ts";
import { buildSessionHeaders } from "@/lib/session-headers.ts";

interface BindingsPanelProps {
  databaseId: string;
  sessionId?: string | null;
}

const AMBER_BADGE = "border-amber-500/40 bg-amber-500/12 text-amber-700 dark:text-amber-200";

function TypeHealthBadge({ binding }: { binding: ConsoleBindingInfo }) {
  if (binding.inspectError) {
    return (
      <Badge variant="destructive">
        <ShieldAlert className="size-3" /> Compile error
      </Badge>
    );
  }
  if (!binding.types.trim()) {
    return (
      <Badge variant="outline" className={AMBER_BADGE}>
        <AlertTriangle className="size-3" /> Types unavailable
      </Badge>
    );
  }
  if (binding.typeWarnings.length === 0) {
    return (
      <Badge variant="success">
        <CheckCircle2 className="size-3" /> Clean types
      </Badge>
    );
  }
  const n = binding.typeWarnings.length;
  return (
    <Badge variant="outline" className={AMBER_BADGE}>
      <AlertTriangle className="size-3" /> {n} type {n === 1 ? "warning" : "warnings"}
    </Badge>
  );
}

function TypeHealthIcon({ binding }: { binding: ConsoleBindingInfo }) {
  if (binding.inspectError) {
    return <ShieldAlert className="size-3.5 shrink-0 text-rose-600 dark:text-rose-400" />;
  }
  if (!binding.types.trim() || binding.typeWarnings.length > 0) {
    return <AlertTriangle className="size-3.5 shrink-0 text-amber-600 dark:text-amber-300" />;
  }
  return <CheckCircle2 className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />;
}

function buildUsageSnippet(binding: ConsoleBindingInfo): string {
  const method = binding.methods[0];
  return method
    ? `const { ${binding.name} } = await db.env();\nconst result = await ${binding.name}.${method}();`
    : `const { ${binding.name} } = await db.env();`;
}

function BindingDetailCard({
  binding,
  onTryInRunner,
  onEdit,
  onDelete,
}: {
  binding: ConsoleBindingInfo;
  onTryInRunner: (snippet: string) => void;
  onEdit: (binding: ConsoleBindingInfo) => void;
  onDelete: (binding: ConsoleBindingInfo) => void;
}) {
  const sourceLines = binding.source ? binding.source.split("\n").length : 0;
  const usageSnippet = buildUsageSnippet(binding);
  const runnerSnippet = buildBindingRunnerSnippet(binding.name, binding.methods[0]);

  return (
    <Card className="min-w-0">
      <CardHeader className="gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle className="font-mono text-base">env.{binding.name}</CardTitle>
            <TypeHealthBadge binding={binding} />
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={Boolean(binding.inspectError)}
              onClick={() => onTryInRunner(runnerSnippet)}
            >
              <Play className="size-3" />
              <span>Try in Runner</span>
            </Button>
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() => onEdit(binding)}
            >
              <Pencil className="size-3" />
              <span>Edit</span>
            </Button>
            <Button
              type="button"
              size="xs"
              variant="destructive"
              aria-label={`Delete binding env.${binding.name}`}
              onClick={() => onDelete(binding)}
            >
              <Trash2 className="size-3" />
              <span>Delete</span>
            </Button>
          </div>
        </div>
        <CardDescription>{binding.description}</CardDescription>
      </CardHeader>

      <CardContent className="min-w-0 space-y-4">
        {binding.inspectError && (
          <Alert variant="destructive">
            <div className="min-w-0 space-y-1">
              <p className="font-medium">Binding could not be compiled or inspected</p>
              <p className="break-words font-mono text-xs">{binding.inspectError}</p>
            </div>
          </Alert>
        )}

        {binding.typeWarnings.length > 0 && (
          <div className="rounded-lg border border-amber-500/35 bg-amber-500/10 p-3 text-amber-900 dark:text-amber-100">
            <div className="mb-1.5 flex items-center gap-1.5 text-xs font-semibold">
              <AlertTriangle className="size-3.5 shrink-0" />
              <span>oxc isolatedDeclarations warnings ({binding.typeWarnings.length})</span>
            </div>
            <ul className="space-y-1 font-mono text-xs leading-relaxed">
              {binding.typeWarnings.map((warning, idx) => (
                <li key={`${idx}-${warning}`} className="break-words">
                  {warning}
                </li>
              ))}
            </ul>
          </div>
        )}

        <div className="space-y-1.5">
          <div className="text-xs font-medium text-muted-foreground">
            Public Methods ({binding.methods.length})
          </div>
          {binding.methods.length > 0 ? (
            <div className="flex flex-wrap gap-1.5">
              {binding.methods.map((method) => (
                <button
                  key={method}
                  type="button"
                  disabled={Boolean(binding.inspectError)}
                  title={`Try env.${binding.name}.${method}() in Runner`}
                  onClick={() => onTryInRunner(buildBindingRunnerSnippet(binding.name, method))}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-border bg-muted/60 px-2 py-0.5 font-mono text-xs text-foreground transition-colors hover:border-primary/45 hover:bg-primary/10 disabled:cursor-not-allowed disabled:opacity-55"
                >
                  <span>{method}()</span>
                  <Play className="size-2.5 text-muted-foreground" />
                </button>
              ))}
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">No public class methods detected.</p>
          )}
        </div>

        <div className="min-w-0 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-medium text-foreground">
              <Terminal className="size-3.5 text-primary" />
              <span>Usage</span>
            </div>
            <CopyButton value={usageSnippet} label="Copy snippet" copiedLabel="Copied" />
          </div>
          <div className="min-w-0 overflow-hidden rounded-lg border border-border bg-muted/40">
            <pre className="overflow-auto p-3 font-mono text-xs leading-relaxed text-foreground">
              <code>{usageSnippet}</code>
            </pre>
          </div>
        </div>

        <Separator />

        <div className="min-w-0 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-medium text-foreground">
              <FileCode2 className="size-3.5 text-primary" />
              <span>Extracted Declarations (.d.ts)</span>
              <span className="font-normal text-muted-foreground">oxc isolatedDeclarations</span>
            </div>
            <CopyButton
              value={binding.types}
              label="Copy .d.ts"
              copiedLabel="Copied .d.ts"
              disabled={!binding.types}
            />
          </div>
          <div className="min-w-0 overflow-hidden rounded-lg border border-border bg-muted/40">
            <pre className="max-h-96 overflow-auto p-3.5 font-mono text-xs leading-relaxed text-foreground">
              <code>{binding.types || "// No TypeScript declarations emitted."}</code>
            </pre>
          </div>
        </div>

        {binding.source !== undefined && (
          <details className="group min-w-0 rounded-lg border border-border/80 bg-muted/20">
            <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-3 py-2 text-xs font-medium text-foreground select-none hover:bg-muted/40">
              <span className="flex items-center gap-1.5">
                <ChevronRight className="size-3.5 text-muted-foreground transition-transform group-open:rotate-90" />
                <Code2 className="size-3.5 text-muted-foreground" />
                <span>TypeScript Source</span>
              </span>
              <span className="font-mono text-[11px] font-normal text-muted-foreground">
                {sourceLines} {sourceLines === 1 ? "line" : "lines"}
              </span>
            </summary>
            <div className="min-w-0 border-t border-border/70">
              <div className="flex items-center justify-between gap-2 border-b border-border/60 bg-muted/30 px-3 py-1.5 text-[11px] text-muted-foreground">
                <span className="truncate font-mono">flamingo:bindings/{binding.name}</span>
                <CopyButton value={binding.source} label="Copy source" copiedLabel="Copied" />
              </div>
              <pre className="max-h-[28rem] overflow-auto p-3.5 font-mono text-xs leading-relaxed text-foreground">
                <code>{binding.source}</code>
              </pre>
            </div>
          </details>
        )}
      </CardContent>
    </Card>
  );
}

export function BindingsPanel({ databaseId, sessionId }: BindingsPanelProps) {
  const [data, setData] = useState<ConsoleDatabaseBindingsResponse | null>(null);
  const [selectedName, setSelectedName] = useState<string | null>(null);
  const [runnerCode, setRunnerCode] = useState(DEFAULT_CODE_RUNNER_SNIPPET);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingBinding, setEditingBinding] = useState<ConsoleBindingInfo | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ConsoleBindingInfo | null>(null);
  const [deleting, setDeleting] = useState(false);
  const deletingRef = useRef(false);
  const activeDatabaseIdRef = useRef(databaseId);
  activeDatabaseIdRef.current = databaseId;
  const requestAbortRef = useRef<AbortController | null>(null);
  const runnerSectionRef = useRef<HTMLDivElement | null>(null);

  const load = useCallback(
    async (opts?: { isRefresh?: boolean }) => {
      requestAbortRef.current?.abort();
      const controller = new AbortController();
      requestAbortRef.current = controller;
      const { signal } = controller;

      if (opts?.isRefresh) setRefreshing(true);
      else setLoading(true);
      setError(null);
      try {
        const res = await fetch(
          `/api/console/databases/${encodeURIComponent(databaseId)}/bindings`,
          {
            signal,
            headers: buildSessionHeaders(sessionId, { Accept: "application/json" }),
          },
        );
        const body = (await res.json().catch(() => ({}))) as {
          error?: { message?: string };
        } & Partial<ConsoleDatabaseBindingsResponse>;
        if (signal.aborted) return;
        if (!res.ok) {
          throw new Error(body.error?.message ?? `Failed to load bindings (${res.status})`);
        }
        const next: ConsoleDatabaseBindingsResponse = {
          bindings: Array.isArray(body.bindings) ? body.bindings : [],
        };
        setData(next);
        setSelectedName((prev) =>
          prev && next.bindings.some((b) => b.name === prev)
            ? prev
            : (next.bindings[0]?.name ?? null),
        );
      } catch (err) {
        if (!signal.aborted) setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (requestAbortRef.current === controller) {
          requestAbortRef.current = null;
        }
        if (!signal.aborted) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [databaseId, sessionId],
  );

  useEffect(() => {
    setData(null);
    setSelectedName(null);
    setEditorOpen(false);
    setEditingBinding(null);
    setDeleteTarget(null);
    setRunnerCode(DEFAULT_CODE_RUNNER_SNIPPET);
    void load();
    return () => {
      requestAbortRef.current?.abort();
      requestAbortRef.current = null;
    };
  }, [load]);

  const bindings = data?.bindings ?? [];
  const selectedBinding = bindings.find((b) => b.name === selectedName) ?? bindings[0] ?? null;
  const bindingNames = useMemo(() => bindings.map((b) => b.name), [bindings]);
  const bindingMethods = useMemo(
    () => Object.fromEntries(bindings.map((b) => [b.name, b.methods])),
    [bindings],
  );

  const handleTryInRunner = useCallback((snippet: string) => {
    setRunnerCode(snippet);
    runnerSectionRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, []);

  const handleOpenCreate = useCallback(() => {
    setEditingBinding(null);
    setEditorOpen(true);
  }, []);

  const handleOpenEdit = useCallback((binding: ConsoleBindingInfo) => {
    setEditingBinding(binding);
    setEditorOpen(true);
  }, []);

  const handleBindingSaved = useCallback(
    (saved: ConsoleBindingInfo) => {
      const targetDatabaseId = databaseId;
      if (activeDatabaseIdRef.current !== targetDatabaseId) return;
      setData((prev) => {
        const list = prev?.bindings ?? [];
        const nextBindings = [
          ...list.filter((b) => b.name !== saved.name),
          saved,
        ].sort((a, b) => a.name.localeCompare(b.name));
        return { bindings: nextBindings };
      });
      setSelectedName(saved.name);
      void load({ isRefresh: true });
    },
    [databaseId, load],
  );

  const handleConfirmDelete = useCallback(async () => {
    if (!deleteTarget || deletingRef.current) return;
    const target = deleteTarget;
    const targetDatabaseId = databaseId;
    deletingRef.current = true;
    setDeleting(true);
    try {
      const res = await fetch(
        `/api/console/databases/${encodeURIComponent(targetDatabaseId)}/bindings/${encodeURIComponent(target.name)}`,
        {
          method: "DELETE",
          headers: buildSessionHeaders(sessionId, { Accept: "application/json" }),
        },
      );
      const body = await res.json().catch(() => ({}));
      if (activeDatabaseIdRef.current !== targetDatabaseId) return;
      if (!res.ok) {
        const apiErr = consoleApiError(body, res.status);
        toastManager.add({
          title: `Could not delete env.${target.name}`,
          description: apiErr.hint ? `${apiErr.message} ${apiErr.hint}` : apiErr.message,
          type: "error",
        });
        return;
      }
      const remaining = (data?.bindings ?? []).filter((b) => b.name !== target.name);
      setDeleteTarget(null);
      setData((prev) =>
        prev ? { bindings: prev.bindings.filter((b) => b.name !== target.name) } : prev,
      );
      setSelectedName((cur) => (cur === target.name ? (remaining[0]?.name ?? null) : cur));
      toastManager.add({
        title: `Deleted env.${target.name}`,
        description: `Removed flamingo:bindings/${target.name} from this database.`,
        type: "success",
      });
      void load({ isRefresh: true });
    } catch (err) {
      if (activeDatabaseIdRef.current !== targetDatabaseId) return;
      toastManager.add({
        title: `Could not delete env.${target.name}`,
        description: err instanceof Error ? err.message : "Network error while deleting binding.",
        type: "error",
      });
    } finally {
      deletingRef.current = false;
      setDeleting(false);
    }
  }, [data, databaseId, deleteTarget, load, sessionId]);

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader className="flex-row flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <CardTitle className="flex flex-wrap items-center gap-2">
              <Blocks className="size-4 text-primary" />
              <span>Stored Bindings</span>
              {!loading && data && (
                <Badge variant="secondary">
                  {bindings.length} {bindings.length === 1 ? "binding" : "bindings"}
                </Badge>
              )}
            </CardTitle>
            <CardDescription>
              Create, edit, and inspect <code className="font-mono text-xs">flamingo:bindings</code>{" "}
              modules, extracted <code className="font-mono text-xs">oxc</code> TypeScript
              declarations, and public methods.
            </CardDescription>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <Button type="button" size="sm" onClick={handleOpenCreate}>
              <Plus className="size-3.5" />
              <span>New binding</span>
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={loading || refreshing}
              onClick={() => void load({ isRefresh: true })}
            >
              <RefreshCw className={`size-3.5 ${refreshing ? "animate-spin" : ""}`} />
              <span>Refresh</span>
            </Button>
          </div>
        </CardHeader>
      </Card>

      {error && (
        <Alert variant="destructive">
          <div className="min-w-0 space-y-1">
            <p className="font-medium">Could not load stored bindings</p>
            <p className="text-xs opacity-90">{error}</p>
          </div>
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={() => void load({ isRefresh: true })}
          >
            Retry
          </Button>
        </Alert>
      )}

      {loading ? (
        <div className="grid gap-4 lg:grid-cols-[260px_minmax(0,1fr)]" aria-busy="true">
          <Card>
            <CardContent className="space-y-2">
              {[0, 1, 2].map((i) => (
                <div
                  key={i}
                  className="h-12 animate-pulse rounded-lg border border-border/70 bg-muted/60"
                />
              ))}
            </CardContent>
          </Card>
          <Card>
            <CardContent className="space-y-3">
              <div className="h-6 w-48 animate-pulse rounded-md bg-muted/60" />
              <div className="h-44 animate-pulse rounded-lg border border-border/70 bg-muted/50" />
            </CardContent>
          </Card>
        </div>
      ) : bindings.length === 0 ? (
        <Card>
          <CardContent className="flex flex-col items-start gap-3 py-4">
            <div className="flex items-center gap-2 text-sm font-medium text-foreground">
              <Terminal className="size-4 text-primary" />
              <span>No stored bindings installed yet</span>
            </div>
            <p className="max-w-2xl text-sm text-muted-foreground">
              Stored bindings live in <code className="font-mono text-xs">flamingo:bindings</code>{" "}
              and run as trusted TypeScript classes exposed on{" "}
              <code className="font-mono text-xs">env.&lt;NAME&gt;</code> for agents (
              <code className="font-mono text-xs">code_execute</code>) and pages (
              <code className="font-mono text-xs">db.env()</code>). Create one right here, sync
              local <code className="font-mono text-xs">bindings/*.ts</code> files with the Flamingo
              CLI, or install one via <code className="font-mono text-xs">bindings_manage</code>.
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <Button type="button" size="sm" onClick={handleOpenCreate}>
                <Plus className="size-3.5" />
                <span>New binding</span>
              </Button>
              <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-muted/40 px-3 py-1.5">
                <code className="font-mono text-xs text-foreground">
                  npx @semistrict/flamingo push
                </code>
                <CopyButton value="npx @semistrict/flamingo push" label="Copy" />
              </div>
            </div>
          </CardContent>
        </Card>
      ) : (
        <Tabs
          orientation="vertical"
          value={selectedBinding?.name ?? ""}
          onValueChange={(value) => {
            if (typeof value === "string") setSelectedName(value);
          }}
          className="grid gap-4 lg:grid-cols-[260px_minmax(0,1fr)]"
        >
          <Card className="h-fit p-3 sm:p-3">
            <TabsList
              aria-label="Stored bindings"
              className="flex h-auto w-full flex-col items-stretch gap-1 border-0 bg-transparent p-0"
            >
              {bindings.map((binding) => (
                <TabsTrigger
                  key={binding.name}
                  value={binding.name}
                  className="flex w-full min-w-0 flex-col items-stretch gap-1 rounded-lg border border-transparent bg-transparent px-3 py-2.5 text-left font-normal whitespace-normal text-foreground hover:border-border/80 hover:bg-muted/50 data-[active]:border-primary/45 data-[active]:bg-primary/10 data-[active]:text-foreground dark:data-[active]:text-foreground"
                >
                  <div className="flex items-center justify-between gap-2">
                    <code className="truncate font-mono text-xs font-semibold">
                      env.{binding.name}
                    </code>
                    <TypeHealthIcon binding={binding} />
                  </div>
                  <div className="text-[11px] text-muted-foreground">
                    {binding.methods.length}{" "}
                    {binding.methods.length === 1 ? "method" : "methods"}
                  </div>
                </TabsTrigger>
              ))}
            </TabsList>
          </Card>
          {bindings.map((binding) => (
            <TabsContent key={binding.name} value={binding.name} className="min-w-0">
              <BindingDetailCard
                binding={binding}
                onTryInRunner={handleTryInRunner}
                onEdit={handleOpenEdit}
                onDelete={setDeleteTarget}
              />
            </TabsContent>
          ))}
        </Tabs>
      )}

      <div ref={runnerSectionRef} className="scroll-mt-4">
        <CodeRunnerPanel
          databaseId={databaseId}
          sessionId={sessionId}
          code={runnerCode}
          bindingNames={bindingNames}
          bindingMethods={bindingMethods}
          onCodeChange={setRunnerCode}
        />
      </div>

      <BindingEditorDialog
        open={editorOpen}
        onOpenChange={setEditorOpen}
        databaseId={databaseId}
        binding={editingBinding}
        sessionId={sessionId}
        onSaved={handleBindingSaved}
      />

      <AlertDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open && !deleting && !deletingRef.current) setDeleteTarget(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete env.{deleteTarget?.name ?? ""}?</AlertDialogTitle>
            <AlertDialogDescription>
              This permanently removes{" "}
              <code className="font-mono text-xs">
                flamingo:bindings/{deleteTarget?.name ?? ""}
              </code>{" "}
              from this database. Agents and hosted pages calling{" "}
              <code className="font-mono text-xs">env.{deleteTarget?.name ?? ""}</code> will stop
              working until it is reinstalled.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting}>Cancel</AlertDialogCancel>
            <Button
              type="button"
              variant="destructive"
              disabled={deleting}
              onClick={() => void handleConfirmDelete()}
            >
              {deleting && <Loader2 className="size-3.5 animate-spin" />}
              <span>Delete</span>
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
