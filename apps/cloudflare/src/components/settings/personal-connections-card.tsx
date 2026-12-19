import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import {
  CheckCircle2,
  ExternalLink,
  FlaskConical,
  KeyRound,
  Loader2,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
  XCircle,
} from "lucide-react";
import {
  PROVIDER_CATALOG,
  findProviderById,
  type PersonalConnectionCreateBody,
  type PersonalConnectionPlacement,
  type PersonalConnectionSummary,
  type ProviderId,
} from "@flamingo/protocol";
import type { PublicSessionUser } from "@/server/console-fns";
import { consoleApiError } from "@/lib/api-error";
import { buildSessionHeaders } from "@/lib/session-headers";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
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
import { toastManager } from "@/components/ui/toast";

interface TestResult {
  ok: boolean;
  status?: number;
  latencyMs?: number;
  identity?: string;
  error?: string;
}

type PlacementKind = PersonalConnectionPlacement["kind"];

const PERSONAL_PROVIDERS = PROVIDER_CATALOG.filter((p) => !p.awsOidc);

function placementLabel(placement: PersonalConnectionPlacement): string {
  switch (placement.kind) {
    case "bearer":
      return "Bearer token";
    case "basic":
      return "HTTP Basic";
    case "header":
      return `Header: ${placement.field}`;
    case "query":
      return `Query: ${placement.field}`;
  }
}

async function callPersonalApi<T>(
  sessionId: string | null | undefined,
  path: string,
  init?: RequestInit,
): Promise<T> {
  const headers = new Headers(
    buildSessionHeaders(sessionId, {
      Accept: "application/json",
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
    }),
  );
  const res = await fetch(path, { ...init, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(consoleApiError(data, res.status).message);
  return data as T;
}

export function PersonalConnectionsCard({ session }: { session: PublicSessionUser }) {
  const [connections, setConnections] = useState<PersonalConnectionSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [busy, setBusy] = useState(false);

  const [testingName, setTestingName] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, TestResult>>({});
  const [revokingKey, setRevokingKey] = useState<string | null>(null);

  // Add / Rotate dialog state
  const [dialogOpen, setDialogOpen] = useState(false);
  const [rotatingTarget, setRotatingTarget] = useState<PersonalConnectionSummary | null>(null);
  const [preset, setPreset] = useState<ProviderId>("github");
  const [name, setName] = useState("github");
  const [hostsText, setHostsText] = useState("api.github.com");
  const [placementKind, setPlacementKind] = useState<PlacementKind>("bearer");
  const [field, setField] = useState("X-API-Key");
  const [valuePrefix, setValuePrefix] = useState("");
  const [secret, setSecret] = useState("");
  const [label, setLabel] = useState("");
  const [formError, setFormError] = useState("");

  // Delete confirmation state
  const [deleteTarget, setDeleteTarget] = useState<PersonalConnectionSummary | null>(null);
  const [deleteError, setDeleteError] = useState("");

  const selectedProvider = useMemo(() => findProviderById(preset), [preset]);
  const isCustomPreset = preset === "custom";

  const refresh = useCallback(
    async (signal?: AbortSignal) => {
      setLoadError("");
      try {
        const res = await callPersonalApi<{ connections: PersonalConnectionSummary[] }>(
          session.sessionId,
          "/api/console/personal-connections",
          { signal },
        );
        if (!signal?.aborted) setConnections(res.connections);
      } catch (err) {
        if (!signal?.aborted) setLoadError((err as Error).message);
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [session.sessionId],
  );

  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal);
    return () => controller.abort();
  }, [refresh]);

  function openAddDialog() {
    setRotatingTarget(null);
    setPreset("github");
    setName("github");
    setHostsText("api.github.com");
    setPlacementKind("bearer");
    setField("X-API-Key");
    setValuePrefix("");
    setSecret("");
    setLabel("");
    setFormError("");
    setDialogOpen(true);
  }

  function openRotateDialog(conn: PersonalConnectionSummary) {
    setRotatingTarget(conn);
    setPreset(conn.preset ?? "custom");
    setName(conn.name);
    setHostsText(conn.hosts.join(", "));
    setPlacementKind(conn.placement.kind);
    setField(
      conn.placement.kind === "header" || conn.placement.kind === "query"
        ? conn.placement.field
        : "X-API-Key",
    );
    setValuePrefix(
      conn.placement.kind === "header" || conn.placement.kind === "query"
        ? (conn.placement.valuePrefix ?? "")
        : "",
    );
    setSecret("");
    setLabel(conn.label ?? "");
    setFormError("");
    setDialogOpen(true);
  }

  function handlePresetChange(next: string | null) {
    if (!next) return;
    const providerId = next as ProviderId;
    setPreset(providerId);
    const provider = findProviderById(providerId);
    if (provider && provider.id !== "custom") {
      setName(provider.id);
      setHostsText(provider.hosts.join(", "));
      if (provider.service) {
        if (
          provider.service.field.toLowerCase() === "authorization" &&
          provider.service.valuePrefix === "Bearer "
        ) {
          setPlacementKind("bearer");
        } else {
          setPlacementKind("header");
          setField(provider.service.field);
          setValuePrefix(provider.service.valuePrefix ?? "");
        }
      } else {
        setPlacementKind("bearer");
      }
    } else {
      setName("");
      setHostsText("");
      setPlacementKind("bearer");
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setFormError("");

    const trimmedName = name.trim().toLowerCase();
    const trimmedSecret = secret.trim();
    if (!trimmedName) {
      setFormError("Enter a connection name.");
      return;
    }
    if (!trimmedSecret) {
      setFormError("Enter a personal token or API key.");
      return;
    }
    const hosts = hostsText
      .split(/[\s,]+/)
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean);
    if (!hosts.length) {
      setFormError("Enter at least one HTTPS hostname.");
      return;
    }

    let placement: PersonalConnectionPlacement;
    if (placementKind === "bearer") {
      placement = { kind: "bearer" };
    } else if (placementKind === "basic") {
      placement = { kind: "basic" };
    } else if (placementKind === "header") {
      if (!field.trim()) {
        setFormError("Enter a header name.");
        return;
      }
      placement = {
        kind: "header",
        field: field.trim(),
        ...(valuePrefix ? { valuePrefix } : {}),
      };
    } else {
      if (!field.trim()) {
        setFormError("Enter a query parameter name.");
        return;
      }
      placement = {
        kind: "query",
        field: field.trim(),
        ...(valuePrefix ? { valuePrefix } : {}),
      };
    }

    const body: PersonalConnectionCreateBody = {
      name: trimmedName,
      ...(isCustomPreset ? {} : { preset }),
      hosts,
      placement,
      secret: trimmedSecret,
      ...(label.trim() ? { label: label.trim() } : {}),
    };

    setBusy(true);
    try {
      await callPersonalApi(session.sessionId, "/api/console/personal-connections", {
        method: "POST",
        body: JSON.stringify(body),
      });
      setSecret("");
      setDialogOpen(false);
      setTestResults((prev) => {
        const next = { ...prev };
        delete next[trimmedName];
        return next;
      });
      await refresh();
      toastManager.add({
        title: rotatingTarget
          ? `Updated personal "${trimmedName}" token`
          : `Saved personal "${trimmedName}" token`,
        type: "success",
      });
    } catch (err) {
      setFormError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function handleTest(conn: PersonalConnectionSummary) {
    if (testingName) return;
    setTestingName(conn.name);
    try {
      const result = await callPersonalApi<TestResult>(
        session.sessionId,
        `/api/console/personal-connections/${encodeURIComponent(conn.name)}/test`,
        { method: "POST" },
      );
      setTestResults((prev) => ({ ...prev, [conn.name]: result }));
    } catch (err) {
      setTestResults((prev) => ({
        ...prev,
        [conn.name]: { ok: false, error: (err as Error).message },
      }));
    } finally {
      setTestingName(null);
    }
  }

  async function handleRevokeGrant(connName: string, databaseId: string, apiAlias: string) {
    const key = `${connName}:${databaseId}:${apiAlias}`;
    if (revokingKey) return;
    setRevokingKey(key);
    try {
      await callPersonalApi(
        session.sessionId,
        `/api/console/personal-connections/${encodeURIComponent(connName)}/grants/${encodeURIComponent(databaseId)}/${encodeURIComponent(apiAlias)}`,
        { method: "DELETE" },
      );
      await refresh();
      toastManager.add({ title: `Revoked database access for "${connName}"`, type: "success" });
    } catch (err) {
      toastManager.add({ title: (err as Error).message, type: "error" });
    } finally {
      setRevokingKey(null);
    }
  }

  async function handleConfirmDelete() {
    if (!deleteTarget || busy) return;
    const target = deleteTarget;
    setBusy(true);
    setDeleteError("");
    try {
      await callPersonalApi(
        session.sessionId,
        `/api/console/personal-connections/${encodeURIComponent(target.name)}`,
        { method: "DELETE" },
      );
      setDeleteTarget(null);
      setTestResults((prev) => {
        const next = { ...prev };
        delete next[target.name];
        return next;
      });
      await refresh();
      toastManager.add({ title: `Deleted personal "${target.name}" token`, type: "success" });
    } catch (err) {
      setDeleteError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Card>
        <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <CardTitle className="flex items-center gap-2">
              <KeyRound className="size-4 text-primary" />
              <span>Personal tokens</span>
            </CardTitle>
            <CardDescription>
              Encrypted personal access tokens (PATs) and API keys stored privately in your account.
              Never shared with teammates or readable by hosted pages.
            </CardDescription>
          </div>
          <Button size="sm" variant="outline" disabled={busy} onClick={openAddDialog}>
            <Plus className="size-3.5" />
            <span>Add personal token</span>
          </Button>
        </CardHeader>

        <CardContent className="space-y-3">
          {loadError && (
            <div
              role="alert"
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/35 bg-destructive/10 px-3 py-2 text-sm text-foreground"
            >
              <span>{loadError}</span>
              <Button size="sm" variant="outline" onClick={() => void refresh()}>
                Retry
              </Button>
            </div>
          )}

          {loading ? (
            <div className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
              <Loader2 className="size-4 animate-spin" />
              <span>Loading personal tokens…</span>
            </div>
          ) : connections.length === 0 ? (
            <div className="rounded-lg border border-dashed border-border bg-muted/25 px-4 py-5 text-sm text-muted-foreground">
              No personal tokens saved yet. Add one here or directly from any hosted app&apos;s
              Connection Access modal.
            </div>
          ) : (
            <div className="space-y-3">
              {connections.map((conn) => {
                const provider = conn.preset ? findProviderById(conn.preset) : undefined;
                const test = testResults[conn.name];
                const isTesting = testingName === conn.name;
                return (
                  <div
                    key={conn.name}
                    className="space-y-3 rounded-xl border border-border bg-background/60 p-4"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-semibold text-foreground">
                            {provider?.name ?? conn.name}
                          </span>
                          <Badge variant="secondary" className="font-mono text-[11px]">
                            {conn.name}
                          </Badge>
                          {conn.label && (
                            <Badge variant="outline" className="text-[11px]">
                              {conn.label}
                            </Badge>
                          )}
                          <Badge variant="outline" className="text-[11px] text-muted-foreground">
                            {placementLabel(conn.placement)}
                          </Badge>
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                          <ShieldCheck className="size-3.5 text-primary" />
                          <span>Pinned hosts:</span>
                          {conn.hosts.map((host) => (
                            <code
                              key={host}
                              className="rounded border border-border bg-card px-1.5 py-0.5 font-mono text-[11px] text-foreground"
                            >
                              {host}
                            </code>
                          ))}
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5">
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busy || isTesting}
                          onClick={() => void handleTest(conn)}
                        >
                          {isTesting ? (
                            <Loader2 className="size-3.5 animate-spin" />
                          ) : (
                            <FlaskConical className="size-3.5" />
                          )}
                          <span>Test</span>
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busy}
                          onClick={() => openRotateDialog(conn)}
                        >
                          <RefreshCw className="size-3.5" />
                          <span>Rotate</span>
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busy}
                          className="text-destructive hover:text-destructive"
                          onClick={() => {
                            setDeleteError("");
                            setDeleteTarget(conn);
                          }}
                        >
                          <Trash2 className="size-3.5" />
                          <span>Delete</span>
                        </Button>
                      </div>
                    </div>

                    {test && (
                      <div
                        className={`flex items-center gap-2 rounded-lg border px-3 py-2 text-xs ${
                          test.ok
                            ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                            : "border-destructive/35 bg-destructive/10 text-destructive"
                        }`}
                      >
                        {test.ok ? (
                          <CheckCircle2 className="size-3.5 shrink-0" />
                        ) : (
                          <XCircle className="size-3.5 shrink-0" />
                        )}
                        <span className="min-w-0 [overflow-wrap:anywhere]">
                          {test.ok
                            ? `Verified${test.identity ? ` as ${test.identity}` : ""}${test.latencyMs !== undefined ? ` (${test.latencyMs}ms)` : ""}.`
                            : (test.error ?? "Verification failed.")}
                        </span>
                      </div>
                    )}

                    <div className="space-y-1.5 border-t border-border/70 pt-2.5">
                      <p className="text-xs font-medium text-muted-foreground">
                        Approved databases ({conn.grants.length})
                      </p>
                      {conn.grants.length === 0 ? (
                        <p className="text-xs text-muted-foreground">
                          Not approved for any database yet. You will be prompted before any app can
                          use this token.
                        </p>
                      ) : (
                        <div className="divide-y divide-border/60 rounded-lg border border-border/80 bg-card/50">
                          {conn.grants.map((grant) => {
                            const key = `${conn.name}:${grant.databaseId}:${grant.apiAlias}`;
                            const isRevoking = revokingKey === key;
                            return (
                              <div
                                key={key}
                                className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
                              >
                                <div className="min-w-0 space-y-0.5">
                                  <div className="font-medium text-foreground">
                                    {grant.databaseName ?? grant.databaseId}
                                    {grant.apiAlias && grant.apiAlias !== conn.name && (
                                      <>
                                        {" "}
                                        <span className="font-mono text-[11px] text-muted-foreground">
                                          ({grant.apiAlias})
                                        </span>
                                      </>
                                    )}
                                  </div>
                                  <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                                    <span>Host-pinned:</span>
                                    <span className="font-mono [overflow-wrap:anywhere]">
                                      {grant.hosts.join(", ")}
                                    </span>
                                  </div>
                                </div>
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  disabled={busy || isRevoking}
                                  onClick={() =>
                                    void handleRevokeGrant(
                                      conn.name,
                                      grant.databaseId,
                                      grant.apiAlias,
                                    )
                                  }
                                >
                                  {isRevoking ? (
                                    <Loader2 className="size-3 animate-spin" />
                                  ) : (
                                    <span>Revoke</span>
                                  )}
                                </Button>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </CardContent>
      </Card>

      <Dialog open={dialogOpen} onOpenChange={(open) => !busy && setDialogOpen(open)}>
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
                <Select value={preset} onValueChange={handlePresetChange}>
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
                  value={name}
                  disabled={Boolean(rotatingTarget)}
                  onChange={(e) => setName(e.target.value)}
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
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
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
                value={hostsText}
                disabled={Boolean(rotatingTarget) || !isCustomPreset}
                onChange={(e) => setHostsText(e.target.value)}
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
                    value={placementKind}
                    onValueChange={(v) => v && setPlacementKind(v as PlacementKind)}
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

                {(placementKind === "header" || placementKind === "query") && (
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <div className="space-y-1">
                      <label htmlFor="pc-field" className="text-xs font-medium text-foreground">
                        {placementKind === "header" ? "Header name" : "Query param"}
                      </label>
                      <Input
                        id="pc-field"
                        value={field}
                        onChange={(e) => setField(e.target.value)}
                        placeholder={placementKind === "header" ? "X-API-Key" : "api_key"}
                        className="font-mono text-xs"
                      />
                    </div>
                    <div className="space-y-1">
                      <label htmlFor="pc-prefix" className="text-xs font-medium text-foreground">
                        Prefix (optional)
                      </label>
                      <Input
                        id="pc-prefix"
                        value={valuePrefix}
                        onChange={(e) => setValuePrefix(e.target.value)}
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
                value={secret}
                onChange={(e) => setSecret(e.target.value)}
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
                onClick={() => setDialogOpen(false)}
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

      <AlertDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(open) => {
          if (!open && !busy) {
            setDeleteTarget(null);
            setDeleteError("");
          }
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete personal &ldquo;{deleteTarget?.name}&rdquo; token?</AlertDialogTitle>
            <AlertDialogDescription>
              This permanently removes your encrypted token and revokes access for{" "}
              {deleteTarget?.grants.length
                ? `${deleteTarget.grants.length} approved database(s)`
                : "all databases"}
              .
            </AlertDialogDescription>
          </AlertDialogHeader>
          {deleteError && (
            <div
              role="alert"
              className="rounded-lg border border-destructive/35 bg-destructive/10 px-3 py-2 text-xs text-destructive"
            >
              {deleteError}
            </div>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={busy}
              onClick={(e) => {
                e.preventDefault();
                void handleConfirmDelete();
              }}
            >
              {busy ? "Deleting…" : "Delete token"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
