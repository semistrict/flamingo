import { useEffect, useState } from "react";
import { KeyRound, Loader2, Plus } from "lucide-react";
import type { PersonalConnectionCreateBody, PersonalConnectionSummary } from "@flamingo/protocol";
import type { PublicSessionUser } from "@/server/console-fns";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { toastManager } from "@/components/ui/toast";
import { AddPersonalConnectionDialog } from "./personal-connections/add-personal-connection-dialog";
import { DeletePersonalConnectionDialog } from "./personal-connections/delete-personal-connection-dialog";
import { callPersonalApi, type TestResult } from "./personal-connections/helpers";
import { PersonalConnectionRow } from "./personal-connections/personal-connection-row";
import { whilePending, withCleanup } from "@/lib/pending.ts";

export function PersonalConnectionsCard({ session }: { session: PublicSessionUser }) {
  const [connections, setConnections] = useState<PersonalConnectionSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [busy, setBusy] = useState(false);

  const [testingName, setTestingName] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, TestResult>>({});
  const [revokingKey, setRevokingKey] = useState<string | null>(null);

  const [dialogOpen, setDialogOpen] = useState(false);
  const [rotatingTarget, setRotatingTarget] = useState<PersonalConnectionSummary | null>(null);

  const [deleteTarget, setDeleteTarget] = useState<PersonalConnectionSummary | null>(null);
  const [deleteError, setDeleteError] = useState("");

  const refresh = async (signal?: AbortSignal) => {
    setLoadError("");
    await withCleanup(async () => {
      try {
        const res = await callPersonalApi<{ connections: PersonalConnectionSummary[] }>(
          session.sessionId,
          "/api/console/personal-connections",
          { signal },
        );
        if (!signal?.aborted) setConnections(res.connections);
      } catch (err) {
        if (!signal?.aborted) setLoadError((err as Error).message);
      }
    }, () => {
      if (!signal?.aborted) setLoading(false);
    });
  };

  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal);
    return () => controller.abort();
  }, [refresh]);

  function openAddDialog() {
    setRotatingTarget(null);
    setDialogOpen(true);
  }

  function openRotateDialog(conn: PersonalConnectionSummary) {
    setRotatingTarget(conn);
    setDialogOpen(true);
  }

  async function handleSaveConnection(body: PersonalConnectionCreateBody) {
    await whilePending(setBusy, async () => {
      await callPersonalApi(session.sessionId, "/api/console/personal-connections", {
        method: "POST",
        body: JSON.stringify(body),
      });
      setDialogOpen(false);
      setTestResults((prev) => {
        const next = { ...prev };
        delete next[body.name];
        return next;
      });
      await refresh();
      toastManager.add({
        title: rotatingTarget
          ? `Updated personal "${body.name}" token`
          : `Saved personal "${body.name}" token`,
        type: "success",
      });
    });
  }

  async function handleTest(conn: PersonalConnectionSummary) {
    if (testingName) return;
    setTestingName(conn.name);
    await withCleanup(async () => {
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
      }
    }, () => {
      setTestingName(null);
    });
  }

  async function handleRevokeGrant(connName: string, databaseId: string, apiAlias: string) {
    const key = `${connName}:${databaseId}:${apiAlias}`;
    if (revokingKey) return;
    setRevokingKey(key);
    await withCleanup(async () => {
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
      }
    }, () => {
      setRevokingKey(null);
    });
  }

  async function handleConfirmDelete() {
    if (!deleteTarget || busy) return;
    const target = deleteTarget;
    setDeleteError("");
    await whilePending(setBusy, async () => {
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
      }
    });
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
              {connections.map((conn) => (
                <PersonalConnectionRow
                  key={conn.name}
                  connection={conn}
                  busy={busy}
                  testResult={testResults[conn.name]}
                  isTesting={testingName === conn.name}
                  revokingKey={revokingKey}
                  onTest={(c) => void handleTest(c)}
                  onRotate={openRotateDialog}
                  onDelete={(c) => {
                    setDeleteError("");
                    setDeleteTarget(c);
                  }}
                  onRevokeGrant={(connName, databaseId, apiAlias) =>
                    void handleRevokeGrant(connName, databaseId, apiAlias)
                  }
                />
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      <AddPersonalConnectionDialog
        open={dialogOpen}
        rotatingTarget={rotatingTarget}
        busy={busy}
        onOpenChange={setDialogOpen}
        onSave={handleSaveConnection}
      />

      <DeletePersonalConnectionDialog
        target={deleteTarget}
        busy={busy}
        error={deleteError}
        onOpenChange={(open) => {
          if (!open && !busy) {
            setDeleteTarget(null);
            setDeleteError("");
          }
        }}
        onConfirm={() => void handleConfirmDelete()}
      />
    </>
  );
}
