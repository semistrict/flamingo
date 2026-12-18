import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { useMatches } from "@tanstack/react-router";
import { AlertTriangle, Loader2, Plug, Plus, RotateCw } from "lucide-react";
import type {
  ConnectionChange,
  DiscoveredOAuthMetadata,
  Provider,
} from "@flamingo/protocol";
import type {
  ConsoleOverview,
  PublicSessionUser,
  SettingsBaseState,
} from "@/server/console-fns";
import type { ConnectionsDashboard } from "@/sites/connections";
import { resolveDatabaseSiteUrl } from "@/lib/site-url";
import {
  StatusBannerAlert,
  type StatusBanner,
} from "@/components/settings/status-banner";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "./ui/alert-dialog";
import { Button } from "./ui/button";
import { toastManager } from "./ui/toast";
import { ConnectionCard } from "./connections/connection-card";
import {
  ConnectionActionDialog,
  DeleteConnectionDialog,
} from "./connections/connection-dialogs";
import {
  callConnectionsApi,
  ROW_CLASS,
  SUBTLE_CLASS,
  updateGrantResourcesApi,
  type Connection,
  type ConnectionAction,
  type ConnectionTestResult,
  type GrantResourceUpdateRequest,
} from "./connections/panel-shared";
import { PendingRequestsCard } from "./connections/pending-requests-card";
import { ViewerAccountsCard } from "./connections/viewer-accounts-card";

export { ConnectionCard } from "./connections/connection-card";
export {
  ConnectionActionDialog,
  DeleteConnectionDialog,
} from "./connections/connection-dialogs";
export { PendingRequestsCard } from "./connections/pending-requests-card";
export { ViewerAccountsCard } from "./connections/viewer-accounts-card";

export function ConnectionsPanel({
  session,
  origin,
  overview: overviewProp,
}: {
  session: PublicSessionUser;
  origin: string;
  overview?: ConsoleOverview | null;
}) {
  const routeOverview = useMatches({
    select: (matches) =>
      (matches.find((m) => m.routeId === "/settings")?.loaderData as SettingsBaseState | undefined)
        ?.overview ?? null,
  });
  const overview = overviewProp ?? routeOverview;

  const [data, setData] = useState<ConnectionsDashboard>();
  const [edit, setEdit] = useState<ConnectionAction>();
  const [selectedProvider, setSelectedProvider] = useState<Provider | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const [error, setError] = useState("");
  const [testingName, setTestingName] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, ConnectionTestResult>>({});
  const [deleteTarget, setDeleteTarget] = useState<Connection | null>(null);
  const [deleteError, setDeleteError] = useState("");
  const [updatingResourceKey, setUpdatingResourceKey] = useState<string | null>(null);
  const [pendingClearResource, setPendingClearResource] =
    useState<GrantResourceUpdateRequest | null>(null);
  const [resourceStatus, setResourceStatus] = useState<StatusBanner | null>(null);

  const enrichedConnections = useMemo<Connection[]>(() => {
    if (!data) return [];
    const dbById = new Map((overview?.databases ?? []).map((db) => [db.id, db]));
    return data.connections.map((c) => ({
      ...c,
      grants: c.grants.map((g) => {
        const dbMeta = dbById.get(g.db);
        const siteUrl = g.hasSite
          ? (dbMeta?.siteUrl ??
            resolveDatabaseSiteUrl({
              origin,
              subdomainBase: overview?.siteSubdomainBase ?? null,
              orgId: session.orgId,
              orgSlug: overview?.orgSlug ?? null,
              databaseId: g.db,
              databaseSlug: dbMeta?.slug ?? null,
              siteRoute: dbMeta?.siteRoute ?? null,
              hasSite: true,
            }))
          : null;
        return {
          ...g,
          resources: g.resources ?? [],
          siteUrl,
        };
      }),
    }));
  }, [data, origin, overview, session.orgId]);

  const existingNames = useMemo(
    () => new Set(enrichedConnections.map((c) => c.name)),
    [enrichedConnections],
  );

  const refresh = useCallback(
    async (signal?: AbortSignal) => {
      setFailure("");
      try {
        const fresh = await callConnectionsApi<ConnectionsDashboard>(session, undefined, "", signal);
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
        const draft = await callConnectionsApi<ConnectionChange>(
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

  function open(next?: ConnectionAction) {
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
      return callConnectionsApi<DiscoveredOAuthMetadata>(session, body);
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
      const result = await callConnectionsApi<ConnectionTestResult>(session, body);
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
      await callConnectionsApi(session, body);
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

  async function executeGrantResourceUpdate(req: GrantResourceUpdateRequest) {
    if (updatingResourceKey || busy) return;
    const key = `${req.grant.grant_key}:${req.kind}`;
    const isClear = Boolean(req.clear || req.resources.length === 0);
    setUpdatingResourceKey(key);
    setResourceStatus(null);
    try {
      await updateGrantResourcesApi(session, {
        databaseId: req.grant.db,
        alias: req.grant.alias,
        body: isClear
          ? { kind: req.kind, clear: true }
          : { kind: req.kind, resources: req.resources },
      });
      setPendingClearResource(null);
      await refresh();
      const title = isClear
        ? `Cleared ${req.kindLabel.toLowerCase()} limit on ${req.grant.title} (${req.grant.alias})`
        : `Removed ${req.removedLabel ?? req.kindLabel.toLowerCase()} from ${req.grant.title} (${req.grant.alias})`;
      setResourceStatus({ kind: "success", title });
      toastManager.add({ title, type: "success" });
    } catch (e) {
      setPendingClearResource(null);
      setResourceStatus({
        kind: "destructive",
        title: "Could not update approved resources",
        detail: (e as Error).message,
      });
    } finally {
      setUpdatingResourceKey(null);
    }
  }

  function handleRequestGrantResourceUpdate(req: GrantResourceUpdateRequest) {
    if (req.clear || req.resources.length === 0) {
      setPendingClearResource(req);
      return;
    }
    void executeGrantResourceUpdate(req);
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
      await callConnectionsApi(session, body);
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

  return (
    <div className="space-y-5">
      <div className={ROW_CLASS}>
        <div>
          <h2 className="text-xl font-semibold tracking-tight">Connections</h2>
          <p className={SUBTLE_CLASS}>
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
          className={`${ROW_CLASS} rounded-xl border border-destructive/35 bg-destructive/10 px-4 py-3`}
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

      {resourceStatus && <StatusBannerAlert banner={resourceStatus} />}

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
          <PendingRequestsCard
            requests={data.requests}
            connections={enrichedConnections}
            busy={busy}
            onAction={open}
          />

          {enrichedConnections.length === 0 && data.requests.length === 0 && (
            <div className="flex flex-col items-center justify-center gap-3 rounded-2xl border border-dashed border-border bg-card/45 px-6 py-12 text-center">
              <div className="flex size-11 items-center justify-center rounded-xl border border-border bg-card text-primary">
                <Plug className="size-5" />
              </div>
              <div className="space-y-1">
                <h3 className="text-base font-semibold text-foreground">No connections yet</h3>
                <p className="max-w-md text-sm text-muted-foreground">
                  Connect AWS (Keyless OIDC), Cloudflare, GitHub, Google Workspace, Notion, Slack,
                  Stripe, OpenAI, Anthropic, or any custom HTTPS API to share safely across
                  databases.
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

          {enrichedConnections.map((c) => (
            <ConnectionCard
              key={c.name}
              connection={c}
              members={data.members}
              orgId={session.orgId}
              origin={origin}
              busy={busy}
              testingName={testingName}
              testResult={testResults[c.name]}
              updatingResourceKey={updatingResourceKey}
              onTest={(conn) => void handleTestConnection(conn)}
              onAction={open}
              onDelete={(conn) => {
                setDeleteError("");
                setDeleteTarget(conn);
              }}
              onUpdateGrantResources={handleRequestGrantResourceUpdate}
            />
          ))}

          <ViewerAccountsCard accounts={data.accounts} busy={busy} onAction={open} />
        </div>
      )}

      <ConnectionActionDialog
        edit={edit}
        busy={busy}
        error={error}
        session={session}
        origin={origin}
        members={data?.members}
        workloadIssuer={data?.workloadIdentityIssuer}
        selectedProvider={selectedProvider}
        onSelectProvider={setSelectedProvider}
        existingNames={existingNames}
        testResults={testResults}
        onDiscoverIssuer={handleDiscoverIssuer}
        onClose={() => open()}
        onSubmit={submit}
      />

      <DeleteConnectionDialog
        target={deleteTarget}
        busy={busy}
        error={deleteError}
        onClose={() => {
          setDeleteTarget(null);
          setDeleteError("");
        }}
        onConfirm={() => void handleConfirmDelete()}
      />

      <AlertDialog
        open={Boolean(pendingClearResource)}
        onOpenChange={(isOpen) => {
          if (!isOpen && !updatingResourceKey) setPendingClearResource(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle className="flex items-center gap-2">
              <AlertTriangle className="size-4 shrink-0 text-amber-600 dark:text-amber-400" />
              <span>
                Clear {pendingClearResource?.kindLabel.toLowerCase()} limit?
              </span>
            </AlertDialogTitle>
            <AlertDialogDescription>
              {pendingClearResource?.removedLabel ? (
                <>
                  Removing the last approved{" "}
                  <strong className="font-medium text-foreground">
                    {pendingClearResource.kindLabel.toLowerCase()}
                  </strong>{" "}
                  (
                  <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs text-foreground">
                    {pendingClearResource.removedLabel}
                  </code>
                  ) will lift the {pendingClearResource.kindLabel.toLowerCase()} restriction on{" "}
                  <strong className="font-medium text-foreground">
                    {pendingClearResource.grant.title}
                  </strong>{" "}
                  (
                  <code className="font-mono text-xs text-foreground">
                    {pendingClearResource.grant.alias}
                  </code>
                  ), making that grant unscoped for {pendingClearResource.kindLabel.toLowerCase()}{" "}
                  resources within its allowed host and path rules.
                </>
              ) : (
                <>
                  Clearing all approved{" "}
                  <strong className="font-medium text-foreground">
                    {pendingClearResource?.kindLabel.toLowerCase()}
                  </strong>{" "}
                  resources on{" "}
                  <strong className="font-medium text-foreground">
                    {pendingClearResource?.grant.title}
                  </strong>{" "}
                  (
                  <code className="font-mono text-xs text-foreground">
                    {pendingClearResource?.grant.alias}
                  </code>
                  ) will lift the {pendingClearResource?.kindLabel.toLowerCase()} limit, making
                  that grant unscoped for {pendingClearResource?.kindLabel.toLowerCase()} resources
                  within its allowed host and path rules.
                </>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={Boolean(updatingResourceKey)}>Cancel</AlertDialogCancel>
            <Button
              variant="destructive"
              disabled={Boolean(updatingResourceKey)}
              onClick={() => {
                if (pendingClearResource) {
                  void executeGrantResourceUpdate(pendingClearResource);
                }
              }}
            >
              {updatingResourceKey ? (
                <>
                  <Loader2 className="size-3.5 animate-spin" />
                  <span>Clearing…</span>
                </>
              ) : (
                <span>Clear limit</span>
              )}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
