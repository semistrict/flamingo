import { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, Blocks, CheckCircle2, ChevronRight, Code2, FileCode2, Plug, RefreshCw, ShieldAlert, Terminal } from "lucide-react";
import type { ConsoleBindingApiStatus, ConsoleBindingInfo, ConsoleDatabaseBindingsResponse } from "@/api/console-databases-api.ts";
import { CopyButton } from "@/components/copy-button";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";

interface BindingsPanelProps {
  databaseId: string;
}

const AMBER_BADGE = "border-amber-500/40 bg-amber-500/12 text-amber-700 dark:text-amber-200";
const GRANT_LABELS: Record<string, string> = {
  ready: "Ready", needs_grant: "Needs grant", needs_connect: "Needs connect", needs_setup: "Needs setup", needs_resource: "Needs resources",
};

function GrantStateBadge({ state }: { state: ConsoleBindingApiStatus["grantState"] }) {
  const label = (state && GRANT_LABELS[state]) || "Configured";
  if (state === "ready") return <Badge variant="success">{label}</Badge>;
  const isPending = state === "needs_grant" || state === "needs_connect" || state === "needs_setup" || state === "needs_resource";
  return <Badge variant="outline" className={isPending ? AMBER_BADGE : undefined}>{label}</Badge>;
}

function TypeHealthBadge({ binding }: { binding: ConsoleBindingInfo }) {
  if (binding.inspectError) return <Badge variant="destructive"><ShieldAlert className="size-3" /> Compile error</Badge>;
  if (!binding.types.trim()) return <Badge variant="outline" className={AMBER_BADGE}><AlertTriangle className="size-3" /> Types unavailable</Badge>;
  if (binding.typeWarnings.length === 0) return <Badge variant="success"><CheckCircle2 className="size-3" /> Clean types</Badge>;
  const n = binding.typeWarnings.length;
  return <Badge variant="outline" className={AMBER_BADGE}><AlertTriangle className="size-3" /> {n} type {n === 1 ? "warning" : "warnings"}</Badge>;
}

function TypeHealthIcon({ binding }: { binding: ConsoleBindingInfo }) {
  if (binding.inspectError) return <ShieldAlert className="size-3.5 shrink-0 text-rose-600 dark:text-rose-400" />;
  if (!binding.types.trim() || binding.typeWarnings.length > 0) return <AlertTriangle className="size-3.5 shrink-0 text-amber-600 dark:text-amber-300" />;
  return <CheckCircle2 className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />;
}

function BindingDetailCard({
  binding,
  linkedApis,
}: {
  binding: ConsoleBindingInfo;
  linkedApis: ConsoleBindingApiStatus[];
}) {
  const sourceLines = binding.source ? binding.source.split("\n").length : 0;

  return (
    <Card className="min-w-0">
      <CardHeader className="gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <CardTitle className="font-mono text-base">env.{binding.name}</CardTitle>
          <TypeHealthBadge binding={binding} />
          {linkedApis.map((api) => (
            <Badge key={api.id} variant="secondary" className="gap-1">
              <Plug className="size-3 text-primary" /> Gatekeeper · {api.name || api.id}
            </Badge>
          ))}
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
                <li key={`${idx}-${warning}`} className="break-words">{warning}</li>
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
                <code key={method} className="rounded-md border border-border bg-muted/60 px-2 py-0.5 font-mono text-xs text-foreground">
                  {method}()
                </code>
              ))}
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">No public class methods detected.</p>
          )}
        </div>

        <Separator />

        <div className="min-w-0 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-medium text-foreground">
              <FileCode2 className="size-3.5 text-primary" />
              <span>Extracted Declarations (.d.ts)</span>
              <span className="font-normal text-muted-foreground">oxc isolatedDeclarations</span>
            </div>
            <CopyButton value={binding.types} label="Copy .d.ts" copiedLabel="Copied .d.ts" disabled={!binding.types} />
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

function InstalledApisCard({
  apis,
  bindingNames,
  onSelectBinding,
}: {
  apis: ConsoleBindingApiStatus[];
  bindingNames: Set<string>;
  onSelectBinding: (name: string) => void;
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-sm">
          <Plug className="size-4 text-primary" />
          Installed Outside APIs ({apis.length})
        </CardTitle>
        <CardDescription>
          <code className="font-mono text-xs">flamingo:apis</code> entries available to pages and
          stored bindings, including Gatekeeper links and resource grant status.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {apis.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No outside APIs installed in <code className="font-mono text-xs">flamingo:apis</code> yet.
          </p>
        ) : (
          <div className="grid gap-3 md:grid-cols-2">
            {apis.map((api) => {
              const linked = api.gatekeeperBinding;
              const canJump = Boolean(linked && bindingNames.has(linked));
              return (
                <div key={api.id} className="flex min-w-0 flex-col gap-2 rounded-lg border border-border/80 bg-muted/20 p-3">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-sm font-medium text-foreground">{api.name || api.id}</span>
                        <code className="font-mono text-[11px] text-muted-foreground">{api.id}</code>
                      </div>
                      <p className="truncate font-mono text-[11px] text-muted-foreground">
                        {api.hosts.join(", ")}
                        {api.connectionName ? ` · connection:${api.connectionName}` : ""}
                      </p>
                    </div>
                    <GrantStateBadge state={api.grantState} />
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {linked &&
                      (canJump ? (
                        <Button type="button" size="xs" variant="secondary" onClick={() => onSelectBinding(linked)}>
                          <Blocks className="size-3" />
                          <span className="font-mono">env.{linked}</span>
                        </Button>
                      ) : (
                        <Badge variant="outline" className={AMBER_BADGE}>
                          <Blocks className="size-3" />
                          <span className="font-mono">env.{linked} (missing)</span>
                        </Badge>
                      ))}
                    {(api.availableResourceTypes ?? []).map((kind) => (
                      <Badge key={kind} variant="outline" className="font-mono text-[11px]">{kind}</Badge>
                    ))}
                    {api.resources && api.resources.length > 0 && (
                      <Badge variant="secondary" className="text-[11px]">{api.resources.length} granted</Badge>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

export function BindingsPanel({ databaseId }: BindingsPanelProps) {
  const [data, setData] = useState<ConsoleDatabaseBindingsResponse | null>(null);
  const [selectedName, setSelectedName] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestAbortRef = useRef<AbortController | null>(null);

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
        const res = await fetch(`/api/console/databases/${encodeURIComponent(databaseId)}/bindings`, {
          signal,
          headers: { Accept: "application/json" },
        });
        const body = (await res.json().catch(() => ({}))) as {
          error?: { message?: string };
        } & Partial<ConsoleDatabaseBindingsResponse>;
        if (signal.aborted) return;
        if (!res.ok) throw new Error(body.error?.message ?? `Failed to load bindings (${res.status})`);
        const next: ConsoleDatabaseBindingsResponse = {
          bindings: Array.isArray(body.bindings) ? body.bindings : [],
          apis: Array.isArray(body.apis) ? body.apis : [],
        };
        setData(next);
        setSelectedName((prev) =>
          prev && next.bindings.some((b) => b.name === prev) ? prev : (next.bindings[0]?.name ?? null),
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
    [databaseId],
  );

  useEffect(() => {
    setData(null);
    setSelectedName(null);
    void load();
    return () => {
      requestAbortRef.current?.abort();
      requestAbortRef.current = null;
    };
  }, [load]);

  const bindings = data?.bindings ?? [];
  const apis = data?.apis ?? [];
  const bindingNames = new Set(bindings.map((b) => b.name));
  const selectedBinding = bindings.find((b) => b.name === selectedName) ?? bindings[0] ?? null;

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
              Inspect <code className="font-mono text-xs">flamingo:bindings</code> modules, extracted{" "}
              <code className="font-mono text-xs">oxc</code> TypeScript declarations, public methods,
              and linked <code className="font-mono text-xs">flamingo:apis</code>.
            </CardDescription>
          </div>
          <Button type="button" size="sm" variant="outline" disabled={loading || refreshing} onClick={() => void load({ isRefresh: true })}>
            <RefreshCw className={`size-3.5 ${refreshing ? "animate-spin" : ""}`} />
            <span>Refresh</span>
          </Button>
        </CardHeader>
      </Card>

      {error && (
        <Alert variant="destructive">
          <div className="min-w-0 space-y-1">
            <p className="font-medium">Could not load stored bindings</p>
            <p className="text-xs opacity-90">{error}</p>
          </div>
          <Button type="button" size="xs" variant="outline" onClick={() => void load({ isRefresh: true })}>
            Retry
          </Button>
        </Alert>
      )}

      {loading ? (
        <div className="grid gap-4 lg:grid-cols-[260px_minmax(0,1fr)]" aria-busy="true">
          <Card><CardContent className="space-y-2">{[0, 1, 2].map((i) => <div key={i} className="h-12 animate-pulse rounded-lg border border-border/70 bg-muted/60" />)}</CardContent></Card>
          <Card><CardContent className="space-y-3"><div className="h-6 w-48 animate-pulse rounded-md bg-muted/60" /><div className="h-44 animate-pulse rounded-lg border border-border/70 bg-muted/50" /></CardContent></Card>
        </div>
      ) : bindings.length === 0 ? (
        <Card>
          <CardContent className="flex flex-col items-start gap-3 py-4">
            <div className="flex items-center gap-2 text-sm font-medium text-foreground">
              <Terminal className="size-4 text-primary" />
              <span>No stored bindings installed yet</span>
            </div>
            <p className="max-w-2xl text-sm text-muted-foreground">
              Stored bindings live in <code className="font-mono text-xs">flamingo:bindings</code> and run as trusted TypeScript classes exposed on{" "}
              <code className="font-mono text-xs">env.&lt;NAME&gt;</code> for agents (<code className="font-mono text-xs">code_execute</code>) and pages (<code className="font-mono text-xs">db.env()</code>). Sync local{" "}
              <code className="font-mono text-xs">bindings/*.ts</code> files with the Flamingo CLI or install one via <code className="font-mono text-xs">bindings_manage</code>.
            </p>
            <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2">
              <code className="font-mono text-xs text-foreground">npx @semistrict/flamingo push</code>
              <CopyButton value="npx @semistrict/flamingo push" label="Copy" />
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
              {bindings.map((binding) => {
                const linkedCount = apis.filter((api) => api.gatekeeperBinding === binding.name).length;
                return (
                  <TabsTrigger
                    key={binding.name}
                    value={binding.name}
                    className="flex w-full min-w-0 flex-col items-stretch gap-1 rounded-lg border border-transparent bg-transparent px-3 py-2.5 text-left font-normal whitespace-normal text-foreground hover:border-border/80 hover:bg-muted/50 data-[active]:border-primary/45 data-[active]:bg-primary/10 data-[active]:text-foreground dark:data-[active]:text-foreground"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <code className="truncate font-mono text-xs font-semibold">env.{binding.name}</code>
                      <TypeHealthIcon binding={binding} />
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                      <span>{binding.methods.length} {binding.methods.length === 1 ? "method" : "methods"}</span>
                      {linkedCount > 0 && <span>· {linkedCount} {linkedCount === 1 ? "API" : "APIs"}</span>}
                    </div>
                  </TabsTrigger>
                );
              })}
            </TabsList>
          </Card>
          {bindings.map((binding) => (
            <TabsContent key={binding.name} value={binding.name} className="min-w-0">
              <BindingDetailCard
                binding={binding}
                linkedApis={apis.filter((api) => api.gatekeeperBinding === binding.name)}
              />
            </TabsContent>
          ))}
        </Tabs>
      )}

      {!loading && data && (
        <InstalledApisCard apis={apis} bindingNames={bindingNames} onSelectBinding={(name) => setSelectedName(name)} />
      )}
    </div>
  );
}
