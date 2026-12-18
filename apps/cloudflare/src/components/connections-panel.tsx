import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  CircleUserRound,
  ExternalLink,
  Info,
  Loader2,
  Plug,
  Plus,
  RotateCw,
  Trash2,
  Users,
  XCircle,
} from "lucide-react";
import {
  matchProviderByHosts,
  type ConnectionChange,
  type DiscoveredOAuthMetadata,
  type Provider,
} from "@flamingo/protocol";
import type { PublicSessionUser } from "@/server/console-fns";
import type { ConnectionsDashboard } from "@/sites/connections";
import { consoleApiError } from "@/lib/api-error";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "./ui/alert-dialog";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Card, CardDescription, CardHeader, CardTitle } from "./ui/card";
import { Checkbox } from "./ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./ui/dialog";
import { Input } from "./ui/input";
import { toastManager } from "./ui/toast";
import {
  AwsTrustPolicyPanel,
  BasicSecretInputs,
  buildCloudflareCliAgentInstructions,
  CloudflareAgentInstructionsBanner,
  ConnectionSetup,
  HostChips,
  isInteractiveOAuth,
  matchRequestBundles,
  MultiHeaderSecretInputs,
  Permissions,
  providerForRegistration,
  registrationHosts,
  registrationKindLabel,
  requestSummary,
  SecretInput,
  type AccessRequest,
} from "./connection-setup";
import { CopyButton } from "./copy-button";
import { ProviderIcon } from "./provider-picker";

type Connection = ConnectionsDashboard["connections"][number];
type Members = ConnectionsDashboard["members"];
type Action =
  | { action: "create"; request?: AccessRequest; draft?: ConnectionChange }
  | { action: "grant"; connection: Connection; request: AccessRequest }
  | { action: "disconnect"; account: ConnectionsDashboard["accounts"][number] }
  | { action: "revoke"; connection: Connection; grant: Connection["grants"][number] }
  | { action: "rotate" | "maintainers" | "suspend" | "resume"; connection: Connection };

interface ConnectionTestResult {
  ok: boolean;
  status?: number;
  latencyMs?: number;
  identity?: string;
  account?: string;
  arn?: string;
  needsUserSignIn?: boolean;
  message?: string;
  error?: string;
}

const labels: Record<Action["action"], string> = {
  create: "Create connection",
  grant: "Approve access",
  disconnect: "Disconnect account",
  revoke: "Revoke access",
  rotate: "Replace secret",
  maintainers: "Save maintainers",
  suspend: "Suspend connection",
  resume: "Resume connection",
};

const row = "flex flex-wrap items-center justify-between gap-3";
const subtle = "text-sm text-muted-foreground [overflow-wrap:anywhere]";

async function call<T>(
  session: PublicSessionUser,
  body?: FormData,
  query = "",
  signal?: AbortSignal,
): Promise<T> {
  const headers = new Headers({ Accept: "application/json" });
  if (session.sessionId) headers.set("X-Flamingo-Session-Id", session.sessionId);
  const result = await fetch(
    "/v1/orgs/" + encodeURIComponent(session.orgId) + "/connections" + query,
    {
      headers,
      method: body ? "POST" : "GET",
      body,
      signal,
    },
  );
  const data = await result.json().catch(() => ({}));
  if (!result.ok) throw new Error(consoleApiError(data, result.status).message);
  return data as T;
}

function Maintainers({
  session,
  members,
  connection,
}: {
  session: PublicSessionUser;
  members: Members;
  connection: Connection;
}) {
  const [selected, setSelected] = useState(connection.maintainers);
  const [search, setSearch] = useState("");
  const [options, setOptions] = useState<Members>();
  const [error, setError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    call<Members>(session, undefined, "?members", controller.signal)
      .then(setOptions)
      .catch((e) => {
        if (!controller.signal.aborted) setError((e as Error).message);
      });
    return () => controller.abort();
  }, [session]);

  const choices = new Map(options?.map((m) => [m.id, m.label]));
  for (const m of members) {
    if (connection.maintainers.includes(m.id)) choices.set(m.id, m.label);
  }
  const filtered = [...choices].filter(([, label]) =>
    label.toLowerCase().includes(search.trim().toLowerCase()),
  );

  return (
    <div className="space-y-3">
      <Input
        type="search"
        placeholder="Search members"
        aria-label="Search members"
        value={search}
        onChange={(e) => setSearch(e.target.value)}
      />
      <input type="hidden" name="members" value={selected.join(",")} />
      <div className="max-h-56 space-y-1 overflow-y-auto rounded-lg border border-border/80 bg-muted/20 p-1.5">
        {filtered.map(([id, label]) => {
          const checked = selected.includes(id);
          return (
            <label
              key={id}
              className="flex cursor-pointer items-center gap-3 rounded-md px-2.5 py-2 text-sm transition-colors hover:bg-accent/70"
            >
              <Checkbox
                checked={checked}
                onCheckedChange={(next) =>
                  setSelected((prev) =>
                    next ? (prev.includes(id) ? prev : [...prev, id]) : prev.filter((x) => x !== id),
                  )
                }
              />
              <span className="truncate">{label}</span>
            </label>
          );
        })}
        {options && !filtered.length && <p className={`p-2 ${subtle}`}>No matching members.</p>}
        {!options && !error && <p className={`p-2 ${subtle}`}>Loading members…</p>}
        {error && (
          <p role="alert" className="p-2 text-sm text-destructive">
            {error}
          </p>
        )}
      </div>
      {!selected.includes(session.userId) && (
        <p className="text-sm text-warning">Saving will remove your management access.</p>
      )}
    </div>
  );
}

function GrantAutomationOption() {
  const [automated, setAutomated] = useState(false);
  return (
    <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-border/80 bg-muted/20 p-3 text-sm">
      <input type="hidden" name="automated" value={automated ? "yes" : "no"} />
      <Checkbox
        className="mt-0.5"
        checked={automated}
        onCheckedChange={(checked) => setAutomated(Boolean(checked))}
      />
      <span>Also allow agents, service callers and trusted server bindings to use this key</span>
    </label>
  );
}

function TestStatusPill({ result }: { result: ConnectionTestResult }) {
  if (result.ok && result.needsUserSignIn) {
    return (
      <div className="flex items-start gap-2 rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200">
        <Info className="mt-0.5 size-3.5 shrink-0" />
        <span>
          {result.message ??
            "OAuth app saved — connect an account from any granted site to test live calls."}
        </span>
      </div>
    );
  }

  if (result.ok) {
    const latency = typeof result.latencyMs === "number" ? ` · ${result.latencyMs}ms` : "";
    const account = result.account ? ` (Account ${result.account})` : "";
    const text = result.identity
      ? `Connected as ${result.identity}${account}${latency}`
      : result.message
        ? `${result.message}${latency}`
        : `Connected${latency}`;
    return (
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="success" className="gap-1.5 py-0.5">
          <CheckCircle2 className="size-3" />
          <span>{text}</span>
        </Badge>
      </div>
    );
  }

  const statusText = result.status ? ` (HTTP ${result.status})` : "";
  const latency = typeof result.latencyMs === "number" ? ` · ${result.latencyMs}ms` : "";
  return (
    <div className="flex items-start gap-2 rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-700 dark:text-rose-200">
      <XCircle className="mt-0.5 size-3.5 shrink-0" />
      <span>
        {result.error ?? "Connection test failed"}
        {statusText}
        {latency}
      </span>
    </div>
  );
}

export function ConnectionsPanel({
  session,
  origin,
}: {
  session: PublicSessionUser;
  origin: string;
}) {
  const [data, setData] = useState<ConnectionsDashboard>();
  const [edit, setEdit] = useState<Action>();
  const [selectedProvider, setSelectedProvider] = useState<Provider | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const [error, setError] = useState("");
  const [testingName, setTestingName] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, ConnectionTestResult>>({});
  const [deleteTarget, setDeleteTarget] = useState<Connection | null>(null);
  const [deleteError, setDeleteError] = useState("");

  const existingNames = useMemo(
    () => new Set((data?.connections ?? []).map((c) => c.name)),
    [data?.connections],
  );

  const refresh = useCallback(
    async (signal?: AbortSignal) => {
      setFailure("");
      try {
        const fresh = await call<ConnectionsDashboard>(session, undefined, "", signal);
        if (!signal?.aborted) setData(fresh);
        return fresh;
      } catch (e) {
        if (!signal?.aborted) setFailure((e as Error).message);
      }
    },
    [session],
  );

  useEffect(() => {
    const controller = new AbortController();
    const token = new URLSearchParams(location.hash.slice(1)).get("draft");
    void refresh(controller.signal).then(async (fresh) => {
      if (!fresh || !token || controller.signal.aborted) return;
      try {
        const draft = await call<ConnectionChange>(
          session,
          undefined,
          "?draft=" + encodeURIComponent(token),
          controller.signal,
        );
        if (controller.signal.aborted) return;
        if (draft.action === "create") {
          setSelectedProvider(null);
          setEdit({ action: "create", draft });
        } else {
          const connection = fresh.connections.find(
            (c) => c.name === draft.name && c.manages && c.revision === draft.revision,
          );
          if (!connection) throw new Error("Connection changed. Request a new link.");
          setEdit({ action: "rotate", connection });
        }
        history.replaceState(history.state, "", location.pathname + location.search);
      } catch (e) {
        if (!controller.signal.aborted) setFailure((e as Error).message);
      }
    });
    return () => controller.abort();
  }, [refresh, session]);

  function open(next?: Action) {
    setError("");
    setSelectedProvider(null);
    setEdit(next);
  }

  const handleDiscoverIssuer = useCallback(
    async (issuer: string): Promise<DiscoveredOAuthMetadata> => {
      const body = new FormData();
      body.set("uid", session.userId);
      body.set("action", "discover");
      body.set("issuer", issuer);
      return call<DiscoveredOAuthMetadata>(session, body);
    },
    [session],
  );

  async function handleTestConnection(connection: Connection) {
    if (testingName) return;
    setTestingName(connection.name);
    const body = new FormData();
    body.set("uid", session.userId);
    body.set("action", "test");
    body.set("name", connection.name);
    body.set("revision", connection.revision);
    try {
      const result = await call<ConnectionTestResult>(session, body);
      setTestResults((prev) => ({ ...prev, [connection.name]: result }));
    } catch (e) {
      setTestResults((prev) => ({
        ...prev,
        [connection.name]: { ok: false, error: (e as Error).message },
      }));
    } finally {
      setTestingName(null);
    }
  }

  async function handleConfirmDelete() {
    if (!deleteTarget || busy) return;
    const target = deleteTarget;
    setBusy(true);
    setDeleteError("");
    const body = new FormData();
    body.set("uid", session.userId);
    body.set("action", "delete");
    body.set("name", target.name);
    body.set("revision", target.revision);
    try {
      await call(session, body);
      setDeleteTarget(null);
      setTestResults((prev) => {
        const next = { ...prev };
        delete next[target.name];
        return next;
      });
      await refresh();
      toastManager.add({ title: `Deleted connection "${target.name}"`, type: "success" });
    } catch (e) {
      setDeleteError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!edit || busy) return;
    const body = new FormData(event.currentTarget);
    body.set("uid", session.userId);
    body.set("action", edit.action);
    if ("connection" in edit) {
      body.set("name", edit.connection.name);
      body.set("revision", edit.connection.revision);
    }
    if (edit.action === "disconnect") body.set("name", edit.account.app);
    if (edit.action === "revoke") body.set("grant", edit.grant.grant_key);
    if (edit.action === "grant") {
      const { db, alias, generation } = edit.request;
      body.set("db", db);
      body.set("alias", alias);
      body.set("generation", generation);
    }
    setBusy(true);
    setError("");
    try {
      await call(session, body);
      if ("connection" in edit && (edit.action === "rotate" || edit.action === "suspend")) {
        const clearedName = edit.connection.name;
        setTestResults((prev) => {
          const next = { ...prev };
          delete next[clearedName];
          return next;
        });
      }
      open();
      const fresh = await refresh();
      if (edit.action === "create" && edit.request) {
        const connection = fresh?.connections.find(
          (c) => c.name === edit.request?.name && c.manages,
        );
        const request = fresh?.requests.find(
          (r) =>
            r.db === edit.request?.db &&
            r.alias === edit.request.alias &&
            r.name === connection?.name,
        );
        if (connection && request) return open({ action: "grant", request, connection });
      }
      toastManager.add({
        title:
          edit.action === "grant"
            ? "Access approved for " + edit.request.title
            : "Connections updated",
        type: "success",
      });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const isPickerStep =
    edit?.action === "create" && !edit.request && !edit.draft && !selectedProvider;

  const dialogProvider =
    edit?.action === "create"
      ? edit.draft?.registration
        ? providerForRegistration(edit.draft.registration)
        : edit.request
          ? matchProviderByHosts(edit.request.api.hosts)
          : selectedProvider ?? undefined
      : undefined;

  const dialogTitle = (() => {
    if (!edit) return "";
    if (edit.action === "create") {
      if (isPickerStep) return "Choose a provider";
      if (edit.draft) {
        return dialogProvider
          ? `Complete ${dialogProvider.name} setup`
          : "Complete connection setup";
      }
      if (edit.request) {
        return dialogProvider ? `Set up ${dialogProvider.name}` : "Set up connection";
      }
      return dialogProvider && dialogProvider.id !== "custom"
        ? `Set up ${dialogProvider.name}`
        : "Create custom connection";
    }
    if (edit.action === "maintainers") return "Manage maintainers";
    if (edit.action === "grant") return "Review access for " + edit.request.title;
    return labels[edit.action];
  })();

  const rotatePrefixHint =
    edit?.action === "rotate"
      ? edit.connection.registration.kind === "bearer"
        ? "Bearer "
        : edit.connection.registration.kind === "header" || edit.connection.registration.kind === "query"
          ? edit.connection.registration.valuePrefix ??
            (edit.connection.registration.preset
              ? providerForRegistration(edit.connection.registration)?.service?.valuePrefix
              : undefined)
          : undefined
      : undefined;

  return (
    <div className="space-y-5">
      <div className={row}>
        <div>
          <h2 className="text-xl font-semibold tracking-tight">Connections</h2>
          <p className={subtle}>
            Connect external services once and approve scoped access per database.
          </p>
        </div>
        <Button disabled={busy} onClick={() => open({ action: "create" })}>
          <Plus className="size-4" />
          <span>New connection</span>
        </Button>
      </div>

      {(failure || data?.incomplete) && (
        <div
          role="alert"
          className={`${row} rounded-xl border border-destructive/35 bg-destructive/10 px-4 py-3`}
        >
          <p className="text-sm text-foreground">
            {failure || "Some database requests could not be loaded."}
          </p>
          <Button variant="outline" size="sm" onClick={() => void refresh()}>
            <RotateCw className="size-3.5" />
            <span>Retry</span>
          </Button>
        </div>
      )}

      {!data && !failure && (
        <div
          role="status"
          className="flex items-center gap-2 rounded-xl border border-border/70 bg-card/50 px-4 py-8 text-sm text-muted-foreground"
        >
          <Loader2 className="size-4 animate-spin" />
          <span>Loading connections…</span>
        </div>
      )}

      {data && (
        <div className="space-y-4">
          {/* Pending Database Requests */}
          {data.requests.length > 0 && (
            <Card>
              <CardHeader className="pb-1">
                <CardTitle className="flex items-center gap-2">
                  <span>Database requests</span>
                  <Badge variant="default">{data.requests.length}</Badge>
                </CardTitle>
                <CardDescription>
                  Databases waiting for a connection to be set up or approved.
                </CardDescription>
              </CardHeader>

              <div className="divide-y divide-border/75">
                {data.requests.map((r) => {
                  const c = data.connections.find((item) => item.name === r.name);
                  const matchedProvider = matchProviderByHosts(r.api.hosts);
                  const matchedBundles = matchRequestBundles(r, matchedProvider);
                  const setupCta = matchedProvider
                    ? `Set up ${matchedProvider.name}`
                    : "Set up connection";

                  return (
                    <div
                      key={r.db + "/" + r.alias}
                      className="flex flex-wrap items-start justify-between gap-4 py-4 first:pt-2 last:pb-1"
                    >
                      <div className="flex min-w-0 flex-1 items-start gap-3">
                        <ProviderIcon provider={matchedProvider} size="lg" className="mt-0.5" />
                        <div className="min-w-0 space-y-2">
                          <div className="flex flex-wrap items-center gap-2">
                            <h3 className="font-semibold text-foreground [overflow-wrap:anywhere]">
                              {r.title}
                            </h3>
                            {matchedProvider && (
                              <Badge variant="secondary" className="text-[11px]">
                                {matchedProvider.name}
                              </Badge>
                            )}
                            <Badge variant="outline" className="font-mono text-[11px]">
                              {r.name}
                            </Badge>
                          </div>

                          {matchedBundles.length > 0 ? (
                            <div className="flex flex-wrap items-center gap-1.5">
                              {matchedBundles.map((bundle) => (
                                <Badge
                                  key={bundle.id}
                                  variant="default"
                                  className="px-2 py-0.5 text-[11px] font-normal"
                                >
                                  {bundle.label}
                                </Badge>
                              ))}
                            </div>
                          ) : (
                            <p className={subtle}>{requestSummary(r)}</p>
                          )}

                          <HostChips hosts={r.api.hosts} />
                        </div>
                      </div>

                      <div className="shrink-0 pt-0.5">
                        {!r.registered ? (
                          <Button
                            disabled={busy}
                            onClick={() => open({ action: "create", request: r })}
                          >
                            {setupCta}
                          </Button>
                        ) : c?.manages && !c.suspended ? (
                          <Button
                            disabled={busy}
                            onClick={() => open({ action: "grant", request: r, connection: c })}
                          >
                            Review access
                          </Button>
                        ) : (
                          <Badge variant="outline">
                            {c?.suspended ? "Suspended" : "Awaiting maintainer"}
                          </Badge>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </Card>
          )}

          {/* Empty State When No Connections Exist Yet */}
          {data.connections.length === 0 && data.requests.length === 0 && (
            <div className="flex flex-col items-center justify-center gap-3 rounded-2xl border border-dashed border-border bg-card/45 px-6 py-12 text-center">
              <div className="flex size-11 items-center justify-center rounded-xl border border-border bg-card text-primary">
                <Plug className="size-5" />
              </div>
              <div className="space-y-1">
                <h3 className="text-base font-semibold text-foreground">No connections yet</h3>
                <p className="max-w-md text-sm text-muted-foreground">
                  Connect AWS (Keyless OIDC), Cloudflare, GitHub, Google Workspace, Notion, Slack, Stripe, OpenAI, Anthropic, or any custom HTTPS API to share safely across databases.
                </p>
              </div>
              <Button
                className="mt-1"
                disabled={busy}
                onClick={() => open({ action: "create" })}
              >
                <Plus className="size-4" />
                <span>Add your first connection</span>
              </Button>
            </div>
          )}

          {/* Active & Suspended Connections */}
          {data.connections.map((c) => {
            const matchedProvider = providerForRegistration(c.registration);
            const hosts = registrationHosts(c.registration);
            const testResult = testResults[c.name];
            const isTesting = testingName === c.name;
            const maintainerLabels = data.members
              .filter((m) => c.maintainers.includes(m.id))
              .map((m) => m.label)
              .join(", ");

            return (
              <Card key={c.name}>
                <CardHeader className="min-w-0 space-y-2.5">
                  <div className={row}>
                    <div className="flex min-w-0 items-center gap-2.5">
                      <ProviderIcon provider={matchedProvider} size="md" />
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <CardTitle className="font-mono text-base [overflow-wrap:anywhere]">
                            {c.name}
                          </CardTitle>
                          {matchedProvider && (
                            <Badge variant="secondary" className="text-[11px]">
                              {matchedProvider.name}
                            </Badge>
                          )}
                          <Badge variant="outline" className="text-[11px]">
                            {registrationKindLabel(c.registration)}
                          </Badge>
                        </div>
                        <p className="mt-0.5 text-xs text-muted-foreground">
                          Maintained by {maintainerLabels || "Organization member"}
                        </p>
                      </div>
                    </div>
                    <Badge variant={c.suspended ? "destructive" : "success"}>
                      {c.suspended ? "Suspended" : "Active"}
                    </Badge>
                  </div>

                  <HostChips hosts={hosts} />

                  {c.registration.kind === "aws_oidc" && (
                    <div className="min-w-0 space-y-2.5 pt-1">
                      <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                        <Badge variant="outline" className="font-mono text-[10px]">
                          {c.registration.region}
                        </Badge>
                        {c.registration.services.map((svc) => (
                          <Badge key={svc} variant="secondary" className="font-mono text-[10px]">
                            {svc}
                          </Badge>
                        ))}
                        <code className="break-all rounded border border-border/70 bg-muted/35 px-1.5 py-0.5 font-mono text-[11px] text-foreground">
                          {c.registration.roleArn}
                        </code>
                      </div>
                      {c.awsOidc && (
                        <details className="min-w-0 text-sm">
                          <summary className="cursor-pointer text-xs font-medium text-primary hover:underline">
                            View IAM Role Trust Policy &amp; AWS CLI instructions
                          </summary>
                          <div className="min-w-0 pt-2">
                            <AwsTrustPolicyPanel
                              issuer={c.awsOidc.issuer}
                              subject={c.awsOidc.subject}
                              audience={c.awsOidc.audience}
                              trustPolicyJson={c.awsOidc.trustPolicyJson}
                              roleArn={c.registration.roleArn}
                              connectionName={c.name}
                              region={c.registration.region}
                              services={c.registration.services}
                            />
                          </div>
                        </details>
                      )}
                    </div>
                  )}
                </CardHeader>

                {testResult && <TestStatusPill result={testResult} />}

                {!c.grants.length ? (
                  <p className={subtle}>No databases approved yet.</p>
                ) : (
                  <div className="space-y-2.5 border-t border-border/75 pt-3">
                    {c.grants.map((g) => (
                      <div
                        key={g.grant_key}
                        className={`${row} rounded-lg border border-border/70 bg-muted/20 px-3 py-2.5`}
                      >
                        <details className="min-w-0 flex-auto space-y-2.5 text-sm">
                          <summary className="cursor-pointer font-medium [overflow-wrap:anywhere]">
                            {g.title} · <span className="font-mono text-xs">{g.alias}</span>
                            {!g.current && (
                              <span className="ml-2 text-xs text-muted-foreground">
                                Request unavailable
                              </span>
                            )}
                          </summary>
                          <Permissions api={g.api} />
                          <p className={subtle}>
                            {g.automated ? "Automation allowed" : "Personal sessions only"}
                          </p>
                        </details>
                        <div className="flex shrink-0 items-center gap-1.5">
                          {g.hasSite && g.current && !c.suspended && (
                            <Button
                              size="sm"
                              variant="outline"
                              nativeButton={false}
                              render={<a href={"/sites/" + session.orgId + "/" + g.db + "/"} />}
                            >
                              <span>Open site</span>
                              <ExternalLink className="size-3.5" />
                            </Button>
                          )}
                          {c.manages && (
                            <Button
                              disabled={busy}
                              size="sm"
                              variant="ghost"
                              onClick={() => open({ action: "revoke", connection: c, grant: g })}
                            >
                              Revoke
                            </Button>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/75 pt-3">
                  <div className="flex flex-wrap items-center gap-2">
                    {c.manages && !c.suspended && (
                      <Button
                        disabled={busy || Boolean(testingName)}
                        size="sm"
                        variant="outline"
                        onClick={() => void handleTestConnection(c)}
                      >
                        {isTesting ? (
                          <Loader2 className="size-3.5 animate-spin" />
                        ) : (
                          <Activity className="size-3.5" />
                        )}
                        <span>{isTesting ? "Testing…" : "Test"}</span>
                      </Button>
                    )}
                    {c.manages && (
                      <>
                        <Button
                          disabled={busy}
                          size="sm"
                          variant="outline"
                          onClick={() => open({ action: "maintainers", connection: c })}
                        >
                          <Users className="size-3.5" />
                          <span>Maintainers</span>
                        </Button>
                        {c.registration.kind !== "aws_oidc" && (
                          <Button
                            disabled={busy}
                            size="sm"
                            variant="outline"
                            onClick={() => open({ action: "rotate", connection: c })}
                          >
                            Replace secret
                          </Button>
                        )}
                        {matchedProvider?.id === "cloudflare" && (
                          <CopyButton
                            size="sm"
                            value={buildCloudflareCliAgentInstructions({
                              connectionName: c.name,
                              mode: c.registration.kind === "oauth2" ? "oauth" : "service",
                              origin,
                              accountHint: testResult?.account,
                              isRotation: true,
                            })}
                            label="Copy agent instructions"
                            copiedLabel="Copied instructions"
                          />
                        )}
                      </>
                    )}
                    {(!c.suspended || c.manages) && (
                      <Button
                        disabled={busy}
                        size="sm"
                        variant="ghost"
                        onClick={() =>
                          open({ action: c.suspended ? "resume" : "suspend", connection: c })
                        }
                      >
                        {c.suspended ? "Resume" : "Suspend"}
                      </Button>
                    )}
                  </div>

                  {c.manages && (
                    <Button
                      disabled={busy}
                      size="sm"
                      variant="ghost"
                      className="text-rose-700 hover:bg-destructive/15 hover:text-rose-700 dark:text-rose-300 dark:hover:text-rose-200"
                      onClick={() => {
                        setDeleteError("");
                        setDeleteTarget(c);
                      }}
                    >
                      <Trash2 className="size-3.5" />
                      <span>Delete</span>
                    </Button>
                  )}
                </div>
              </Card>
            );
          })}

          {/* Connected Personal OAuth Accounts */}
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <CircleUserRound className="size-4 text-primary" />
                <span>Your accounts</span>
              </CardTitle>
              <CardDescription>
                {data.accounts.length
                  ? "Disconnecting removes access for all databases in this organization."
                  : "When you connect an account from a site, it will appear here."}
              </CardDescription>
            </CardHeader>
            {data.accounts.length > 0 && (
              <div className="divide-y divide-border/75">
                {data.accounts.map((account) => (
                  <div key={account.app} className={`${row} py-2.5 first:pt-0 last:pb-0`}>
                    <p className="text-sm [overflow-wrap:anywhere]">
                      <span className="font-medium text-foreground">{account.label}</span>{" "}
                      <span className="text-muted-foreground">·</span>{" "}
                      <span className="font-mono text-xs text-muted-foreground">{account.app}</span>
                    </p>
                    <Button
                      disabled={busy}
                      size="sm"
                      variant="outline"
                      onClick={() => open({ action: "disconnect", account })}
                    >
                      Disconnect
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </Card>
        </div>
      )}

      {/* Main Action Dialog (Create / Grant / Rotate / Maintainers / Suspend / Resume / Revoke / Disconnect) */}
      <Dialog
        open={!!edit}
        onOpenChange={(value) => {
          if (!value && !busy) open();
        }}
      >
        {edit && (
          <DialogContent
            className={
              isPickerStep
                ? "w-[min(94vw,760px)] overflow-hidden p-0 sm:p-0"
                : edit.action === "create"
                  ? "w-[min(94vw,42rem)] overflow-hidden p-0 sm:max-w-2xl sm:p-0"
                  : "w-[min(94vw,600px)] overflow-hidden p-0 sm:p-0"
            }
          >
            <form
              className="flex min-h-0 min-w-0 flex-1 flex-col [overflow-wrap:anywhere]"
              onSubmit={submit}
            >
              <div className="min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto p-5 sm:p-6">
                <div className="flex min-w-0 flex-col gap-4 [&>*]:min-w-0">
                  <DialogHeader className="min-w-0 pr-6">
                  <DialogTitle>{dialogTitle}</DialogTitle>
                  <DialogDescription>
                    {edit.action === "create" &&
                      (isPickerStep
                        ? "Pick a curated provider for guided setup, or choose Custom API for any HTTPS service."
                        : edit.request
                          ? `Set up the connection for ${edit.request.title}, then review its access.`
                          : edit.draft
                            ? "Review the validated registration details and enter your secret to finish."
                            : "Follow the steps below to register this connection for your organization.")}
                    {edit.action === "grant" &&
                      `${requestSummary(edit.request)} via ${edit.connection.name} (${edit.request.alias}).`}
                    {edit.action === "disconnect" &&
                      `Remove ${edit.account.label} from all databases using ${edit.account.app} in this organization?`}
                    {edit.action === "rotate" &&
                      `Replace the credential for ${edit.connection.name} (${registrationHosts(edit.connection.registration).join(", ")}) across all approved databases.`}
                    {edit.action === "maintainers" &&
                      `Maintainers can replace the secret, approve databases and change who manages ${edit.connection.name}.`}
                    {edit.action === "suspend" &&
                      `Pause access to ${edit.connection.name} for every database until a maintainer resumes it?`}
                    {edit.action === "resume" &&
                      `Restore access to ${edit.connection.name} for all approved databases?`}
                    {edit.action === "revoke" &&
                      `Remove access to ${edit.connection.name} for ${edit.grant.title} (${edit.grant.alias})?`}
                  </DialogDescription>
                </DialogHeader>

                {edit.action === "create" && (
                  <ConnectionSetup
                    request={edit.request}
                    draft={edit.draft}
                    origin={origin}
                    orgId={session.orgId}
                    workloadIssuer={data?.workloadIdentityIssuer}
                    selectedProvider={selectedProvider}
                    onSelectProvider={setSelectedProvider}
                    existingNames={existingNames}
                    onDiscoverIssuer={handleDiscoverIssuer}
                  />
                )}

                {edit.action === "rotate" && (
                  <div className="min-w-0 space-y-3">
                    {providerForRegistration(edit.connection.registration)?.id === "cloudflare" && (
                      <CloudflareAgentInstructionsBanner
                        connectionName={edit.connection.name}
                        mode={edit.connection.registration.kind === "oauth2" ? "oauth" : "service"}
                        origin={origin}
                        accountHint={testResults[edit.connection.name]?.account}
                        isRotation
                      />
                    )}
                    {edit.connection.registration.kind === "basic" ? (
                      <BasicSecretInputs />
                    ) : edit.connection.registration.kind === "headers" ? (
                      <MultiHeaderSecretInputs fixedFields={edit.connection.registration.fields} />
                    ) : (
                      <>
                        {rotatePrefixHint && (
                          <div className="flex items-start gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-800 dark:text-emerald-200">
                            <Info className="mt-0.5 size-3.5 shrink-0" />
                            <span>
                              Paste your raw token — Flamingo adds{" "}
                              <code className="rounded bg-background/80 px-1 py-0.5 font-mono text-[11px] text-foreground">
                                {rotatePrefixHint}
                              </code>{" "}
                              automatically.
                            </span>
                          </div>
                        )}
                        <SecretInput
                          label="New secret"
                          placeholder={
                            rotatePrefixHint ? "Paste raw token (without prefix)" : "Paste new secret"
                          }
                        />
                      </>
                    )}
                  </div>
                )}

                {edit.action === "maintainers" && data && (
                  <Maintainers
                    session={session}
                    members={data.members}
                    connection={edit.connection}
                  />
                )}

                {edit.action === "grant" && (
                  <div className="space-y-3">
                    <Permissions api={edit.request.api} />
                    <p className={subtle}>
                      Database owners can change pages and rules and store returned data.
                    </p>
                    {isInteractiveOAuth(edit.connection.registration) ? (
                      <p className="text-sm text-foreground/90">
                        Each viewer must also authorize their own account from the site.
                      </p>
                    ) : (
                      <GrantAutomationOption key={edit.request.db + "/" + edit.request.alias} />
                    )}
                  </div>
                )}

                {error && (
                  <p role="alert" className="text-sm text-destructive">
                    {error}
                  </p>
                )}
                </div>
              </div>

              <DialogFooter className="shrink-0 flex-wrap border-t border-border/80 p-4 sm:px-6">
                <Button type="button" variant="ghost" disabled={busy} onClick={() => open()}>
                  Cancel
                </Button>
                {!isPickerStep && (
                  <Button
                    type="submit"
                    disabled={busy}
                    variant={
                      ["revoke", "suspend", "disconnect"].includes(edit.action)
                        ? "destructive"
                        : "default"
                    }
                  >
                    {busy && <Loader2 className="size-4 animate-spin" />}
                    <span>
                      {edit.action === "create" && edit.request
                        ? "Create and review access"
                        : labels[edit.action]}
                    </span>
                  </Button>
                )}
              </DialogFooter>
            </form>
          </DialogContent>
        )}
      </Dialog>

      {/* Base UI AlertDialog for Destructive Connection Deletion */}
      <AlertDialog
        open={!!deleteTarget}
        onOpenChange={(openState) => {
          if (!openState && !busy) {
            setDeleteTarget(null);
            setDeleteError("");
          }
        }}
      >
        {deleteTarget && (
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle className="flex items-center gap-2">
                <AlertTriangle className="size-4 text-rose-600 dark:text-rose-400" />
                <span>Delete &ldquo;{deleteTarget.name}&rdquo;?</span>
              </AlertDialogTitle>
              <AlertDialogDescription>
                This permanently removes the{" "}
                <strong className="font-mono text-foreground">{deleteTarget.name}</strong>{" "}
                {deleteTarget.registration.kind === "aws_oidc"
                  ? "connection and retires its immutable OIDC subject."
                  : "connection and its stored credential."}
                {deleteTarget.grants.length > 0
                  ? ` ${deleteTarget.grants.length} approved ${deleteTarget.grants.length === 1 ? "database" : "databases"} will immediately lose access.`
                  : " This action cannot be undone."}
              </AlertDialogDescription>
            </AlertDialogHeader>

            {deleteError && (
              <p role="alert" className="text-sm text-destructive">
                {deleteError}
              </p>
            )}

            <AlertDialogFooter>
              <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
              <Button
                type="button"
                variant="destructive"
                disabled={busy}
                onClick={() => void handleConfirmDelete()}
              >
                {busy && <Loader2 className="size-4 animate-spin" />}
                <span>Delete connection</span>
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        )}
      </AlertDialog>
    </div>
  );
}
