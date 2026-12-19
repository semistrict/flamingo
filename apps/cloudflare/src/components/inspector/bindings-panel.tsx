import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Blocks, Plus, RefreshCw } from "lucide-react";
import type { ConsoleBindingInfo } from "@/api/console-databases-api.ts";
import { BindingEditorDialog } from "@/components/inspector/binding-editor-dialog";
import {
  CodeRunnerPanel,
  DEFAULT_CODE_RUNNER_SNIPPET,
} from "@/components/inspector/code-runner-panel";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs, TabsContent } from "@/components/ui/tabs";
import { BindingDetailCard } from "./bindings/binding-detail-card";
import {
  BindingSidebar,
  BindingsEmptyState,
  BindingsLoadingSkeleton,
  DeleteBindingDialog,
} from "./bindings/binding-sidebar";
import { SchedulesSection } from "./bindings/schedules-section";
import { useBindings } from "./bindings/use-bindings";

interface BindingsPanelProps {
  databaseId: string;
  sessionId?: string | null;
}

export function BindingsPanel({ databaseId, sessionId }: BindingsPanelProps) {
  const {
    data,
    selectedName,
    setSelectedName,
    loading,
    refreshing,
    error,
    deleteTarget,
    setDeleteTarget,
    deleting,
    load,
    handleBindingSaved,
    handleConfirmDelete,
    handleDeleteDialogOpenChange,
  } = useBindings({ databaseId, sessionId });

  const [runnerCode, setRunnerCode] = useState(DEFAULT_CODE_RUNNER_SNIPPET);
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingBinding, setEditingBinding] = useState<ConsoleBindingInfo | null>(null);
  const runnerSectionRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setEditorOpen(false);
    setEditingBinding(null);
    setRunnerCode(DEFAULT_CODE_RUNNER_SNIPPET);
  }, [databaseId, sessionId]);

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
        <BindingsLoadingSkeleton />
      ) : bindings.length === 0 ? (
        <BindingsEmptyState onCreate={handleOpenCreate} />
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

      <SchedulesSection
        databaseId={databaseId}
        sessionId={sessionId}
        bindings={bindings}
        bindingsLoading={loading}
      />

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

      <DeleteBindingDialog
        target={deleteTarget}
        deleting={deleting}
        onOpenChange={handleDeleteDialogOpenChange}
        onConfirm={() => void handleConfirmDelete()}
      />
    </div>
  );
}
