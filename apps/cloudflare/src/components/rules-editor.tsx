import { useEffect, useMemo, useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import { Braces, FileCode, Loader2, RotateCcw, ShieldCheck, Upload } from "lucide-react";
import type { ActiveRulesBundle } from "@flamingo/protocol";
import { applyInspectorRules } from "@/server/inspector-fns.ts";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { toastManager } from "@/components/ui/toast";
import { cn } from "@/lib/utils";
import { SecurityAuditPanel } from "./rules/rules-audit-panel";
import { AstView, CodeEditor, SegmentedToggle } from "./rules/rules-code-pane";
import { DiagnosticsList } from "./rules/rules-diagnostics";
import {
  ANALYSIS_DEBOUNCE_MS,
  analyzeRules,
  type JumpToLine,
  type PublishFailure,
  type RevealRequest,
} from "./rules/rules-helpers";
import { RulesPlayground } from "./rules/rules-playground-panel";

export { SecurityAuditPanel } from "./rules/rules-audit-panel";
export { AstView, CodeEditor, SegmentedToggle } from "./rules/rules-code-pane";
export { DiagnosticsList } from "./rules/rules-diagnostics";
export { RulesPlayground } from "./rules/rules-playground-panel";

function useDebouncedValue<T>(value: T, delayMs: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delayMs);
    return () => clearTimeout(timer);
  }, [value, delayMs]);
  return debounced;
}

export interface RulesEditorProps {
  databaseId: string;
  initialRules: ActiveRulesBundle;
  onPublished: () => Promise<void>;
}

/** Security Rules workbench: source editor, JSON AST view, Rules Playground, and security audit. */
export function RulesEditor({ databaseId, initialRules, onPublished }: RulesEditorProps) {
  const applyRulesFn = useServerFn(applyInspectorRules);

  const [published, setPublished] = useState(initialRules);
  const [source, setSource] = useState(initialRules.rules);
  const [view, setView] = useState<"source" | "ast">("source");
  const [reveal, setReveal] = useState<RevealRequest | null>(null);
  const [publishing, setPublishing] = useState(false);
  const [publishFailure, setPublishFailure] = useState<PublishFailure | null>(null);

  // Adopt rules published elsewhere, keeping the local draft when it has unpublished edits.
  if (initialRules.version > published.version) {
    if (source === published.rules) setSource(initialRules.rules);
    setPublished(initialRules);
  }

  const analyzedSource = useDebouncedValue(source, ANALYSIS_DEBOUNCE_MS);
  const analysis = useMemo(() => analyzeRules(analyzedSource), [analyzedSource]);
  const analyzing = analyzedSource !== source;
  const dirty = source !== published.rules;
  const failure = publishFailure?.source === source ? publishFailure : null;
  const diagnostics = failure?.diagnostics.length ? failure.diagnostics : analysis.diagnostics;
  const canPublish = dirty && !analyzing && analysis.diagnostics.length === 0 && !publishing;

  const errorLines = useMemo(
    () => new Set(diagnostics.flatMap((d) => (d.line === undefined ? [] : [d.line]))),
    [diagnostics],
  );

  const jumpTo: JumpToLine = (line, column) => {
    setView("source");
    setReveal((prev) => ({ line, column, seq: (prev?.seq ?? 0) + 1 }));
  };

  async function handlePublish() {
    if (!canPublish) return;
    const submitted = source;
    setPublishing(true);
    try {
      const res = await applyRulesFn({ data: { databaseId, rules: submitted } });
      if (!res.ok) {
        setPublishFailure({ source: submitted, error: res.error, diagnostics: res.diagnostics });
        toastManager.add({ title: "Publishing rules failed", description: res.error, type: "error" });
        return;
      }
      setPublishFailure(null);
      setPublished(res.rules);
      setSource((current) => (current === submitted ? res.rules.rules : current));
      toastManager.add({ title: `Published rules (v${res.rules.version})`, type: "success" });
      await onPublished();
    } finally {
      setPublishing(false);
    }
  }

  return (
    <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_400px]">
      <Card className="min-w-0">
        <CardHeader>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle className="flex items-center gap-2">
              <ShieldCheck className="size-4 text-primary" />
              <span>Security Rules</span>
              <Badge variant="secondary" className="font-mono text-[11px]">
                v{published.version}
              </Badge>
              {dirty && (
                <Badge variant="outline" className="text-[10px]">
                  Unpublished changes
                </Badge>
              )}
            </CardTitle>
            <SegmentedToggle
              value={view}
              onChange={setView}
              options={[
                { value: "source", label: "Source", icon: <FileCode className="size-3" /> },
                { value: "ast", label: "JSON AST", icon: <Braces className="size-3" /> },
              ]}
            />
          </div>
          <CardDescription>
            Security Rules evaluated on every request. Database{" "}
            <code className="font-mono text-foreground">owner</code>s and organization{" "}
            <code className="font-mono text-foreground">admin</code>s bypass rules.
          </CardDescription>
        </CardHeader>

        <CardContent className="space-y-3">
          <CodeEditor
            className={cn(view !== "source" && "hidden")}
            value={source}
            onChange={setSource}
            errorLines={errorLines}
            reveal={reveal}
          />
          {view === "ast" && <AstView ast={analysis.ast} />}

          {failure && failure.diagnostics.length === 0 && (
            <Alert variant="destructive">{failure.error}</Alert>
          )}
          <DiagnosticsList diagnostics={diagnostics} analyzing={analyzing} onJump={jumpTo} />

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <Button onClick={handlePublish} disabled={!canPublish}>
              {publishing ? (
                <>
                  <Loader2 className="size-4 animate-spin" />
                  <span>Publishing…</span>
                </>
              ) : (
                <>
                  <Upload className="size-4" />
                  <span>Publish</span>
                </>
              )}
            </Button>
            {dirty && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={publishing}
                onClick={() => setSource(published.rules)}
              >
                <RotateCcw className="size-3.5" />
                <span>Reset</span>
              </Button>
            )}
          </div>
        </CardContent>
      </Card>

      <div className="flex min-w-0 flex-col gap-4">
        <RulesPlayground databaseId={databaseId} source={source} onJump={jumpTo} />
        <SecurityAuditPanel key={published.version} databaseId={databaseId} onJump={jumpTo} />
      </div>
    </div>
  );
}
