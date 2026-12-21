import { useCallback, useEffect, useState } from "react";
import { PanelsTopLeft } from "lucide-react";
import type { EmbeddingApp } from "@flamingo/protocol";
import type { PublicSessionUser } from "@/server/console-fns";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { toastManager } from "@/components/ui/toast";
import { callPersonalApi } from "./personal-connections/helpers";

const APPS_PATH = "/api/console/embedding-apps";

function formatDay(iso: string): string {
  return new Date(iso).toLocaleDateString(undefined, { dateStyle: "medium" });
}

/** Apps the member allowed to show Flamingo pages signed in as them. Nothing until there is one. */
export function EmbeddingAppsCard({ session }: { session: PublicSessionUser }) {
  const [apps, setApps] = useState<EmbeddingApp[]>([]);
  const [error, setError] = useState("");
  const [removing, setRemoving] = useState<string | null>(null);

  const refresh = useCallback(
    async (signal?: AbortSignal) => {
      setError("");
      try {
        const res = await callPersonalApi<{ apps: EmbeddingApp[] }>(session.sessionId, APPS_PATH, { signal });
        if (!signal?.aborted) setApps(res.apps);
      } catch (err) {
        if (!signal?.aborted) setError((err as Error).message);
      }
    },
    [session.sessionId],
  );

  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal);
    return () => controller.abort();
  }, [refresh]);

  async function remove(origin: string) {
    setRemoving(origin);
    try {
      await callPersonalApi(session.sessionId, `${APPS_PATH}?${new URLSearchParams({ origin })}`, { method: "DELETE" });
      await refresh();
      toastManager.add({ title: `${origin} can no longer show your pages`, type: "success" });
    } catch (err) {
      toastManager.add({ title: (err as Error).message, type: "error" });
    } finally {
      setRemoving(null);
    }
  }

  if (apps.length === 0 && !error) return null;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <PanelsTopLeft className="size-4 text-primary" />
          <span>Apps showing Flamingo pages</span>
        </CardTitle>
        <CardDescription>
          You allowed these apps to show pages of this organization, signed in as you. They never get your sign-in.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {error && (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/35 bg-destructive/10 px-3 py-2 text-sm text-foreground"
          >
            <span>{error}</span>
            <Button size="sm" variant="outline" onClick={() => void refresh()}>
              Retry
            </Button>
          </div>
        )}
        {apps.map((app) => (
          <div
            key={app.origin}
            className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-background/60 p-4"
          >
            <div className="min-w-0 space-y-1">
              <div className="font-mono text-sm break-all text-foreground">{app.origin}</div>
              <div className="text-xs text-muted-foreground">
                Allowed {formatDay(app.allowedAt)}, until {formatDay(app.expiresAt)}
              </div>
            </div>
            <Button size="sm" variant="outline" disabled={removing !== null} onClick={() => void remove(app.origin)}>
              {removing === app.origin ? "Removing…" : "Remove access"}
            </Button>
          </div>
        ))}
      </CardContent>
    </Card>
  );
}
