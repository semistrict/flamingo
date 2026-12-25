import { useEffect, useRef } from "react";
import { Blocks, Terminal } from "lucide-react";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs, TabsContent } from "@/components/ui/tabs";
import { BindingDetailCard } from "./bindings/binding-detail-card";
import {
  BindingSidebar,
  BindingsLoadingSkeleton,
} from "./bindings/binding-sidebar";
import { SchedulesSection } from "./bindings/schedules-section";
import { TriggersSection } from "./bindings/triggers-section";
import { useBindings } from "./bindings/use-bindings";

interface BindingsPanelProps {
  databaseId: string;
  sessionId?: string | null;
  liveVersion?: number;
  schedulesLiveVersion?: number;
}

export function BindingsPanel({
  databaseId,
  sessionId,
  liveVersion,
  schedulesLiveVersion,
}: BindingsPanelProps) {
  const {
    data,
    selectedName,
    setSelectedName,
    loading,
    error,
    load,
  } = useBindings({ databaseId, sessionId });

  const lastLiveVersionRef = useRef(liveVersion ?? 0);
  useEffect(() => {
    const version = liveVersion ?? 0;
    if (version === 0) {
      lastLiveVersionRef.current = 0;
      return;
    }
    if (version === lastLiveVersionRef.current) return;
    lastLiveVersionRef.current = version;
    const timer = setTimeout(() => {
      void load({ isRefresh: true });
    }, 150);
    return () => clearTimeout(timer);
  }, [liveVersion, load]);

  const bindings = data?.bindings ?? [];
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
              Inspect deployed <code className="font-mono text-xs">bindings/*.ts</code> modules,
              extracted TypeScript declarations, and scheduled automations. Edit bindings in Git
              and push to update or remove them.
            </CardDescription>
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
        <BindingsLoadingSkeleton />
      ) : bindings.length === 0 ? (
        <Card>
          <CardContent className="flex flex-col items-start gap-3 py-4">
            <div className="flex items-center gap-2 text-sm font-medium text-foreground">
              <Terminal className="size-4 text-primary" />
              <span>No stored bindings deployed yet</span>
            </div>
            <p className="max-w-2xl text-sm text-muted-foreground">
              Stored bindings live in <code className="font-mono text-xs">bindings/*.ts</code> in
              this database&apos;s Git repository and run as trusted TypeScript classes exposed on{" "}
              <code className="font-mono text-xs">env.&lt;NAME&gt;</code> for agents (
              <code className="font-mono text-xs">code_execute</code>) and pages (
              <code className="font-mono text-xs">db.env()</code>). Commit a binding module and{" "}
              <code className="font-mono text-xs">git push</code> to deploy it.
            </p>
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
          <BindingSidebar bindings={bindings} />
          {bindings.map((binding) => (
            <TabsContent key={binding.name} value={binding.name} className="min-w-0">
              <BindingDetailCard binding={binding} databaseId={databaseId} />
            </TabsContent>
          ))}
        </Tabs>
      )}

      <SchedulesSection
        databaseId={databaseId}
        sessionId={sessionId}
        bindings={bindings}
        bindingsLoading={loading}
        liveVersion={schedulesLiveVersion}
      />

      <TriggersSection databaseId={databaseId} sessionId={sessionId} liveVersion={schedulesLiveVersion} />
    </div>
  );
}
