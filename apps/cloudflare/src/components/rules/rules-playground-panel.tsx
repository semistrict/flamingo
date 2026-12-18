import { useState, type FormEvent } from "react";
import { useServerFn } from "@tanstack/react-start";
import { FlaskConical, Loader2, Play } from "lucide-react";
import {
  RULE_METHODS,
  type AllowEvaluation,
  type RuleMethod,
  type RulesTestResult,
} from "@flamingo/protocol";
import { testInspectorRules } from "@/server/inspector-fns.ts";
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
import { Input } from "@/components/ui/input";
import { SelectField } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { DiagnosticsList } from "./rules-diagnostics";
import {
  buildTestInput,
  formatPosition,
  INITIAL_PLAYGROUND_FORM,
  WRITE_METHODS,
  type CallerMode,
  type JumpToLine,
  type PlaygroundForm,
} from "./rules-helpers";

const DOCUMENTS_PREFIX = /^\/databases\/\{[^}]+\}\/documents/;

export interface RulesPlaygroundProps {
  databaseId: string;
  source: string;
  onJump: JumpToLine;
}

export function RulesPlayground({ databaseId, source, onJump }: RulesPlaygroundProps) {
  const testRulesFn = useServerFn(testInspectorRules);
  const [form, setForm] = useState<PlaygroundForm>(INITIAL_PLAYGROUND_FORM);
  const [running, setRunning] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [result, setResult] = useState<RulesTestResult | null>(null);

  const update = (patch: Partial<PlaygroundForm>) => setForm((prev) => ({ ...prev, ...patch }));
  const isWrite = WRITE_METHODS.has(form.method);

  async function handleRun(e: FormEvent) {
    e.preventDefault();
    if (running) return;
    const input = buildTestInput(form, source);
    if (!input.ok) {
      setFormError(input.error);
      return;
    }
    setFormError(null);
    setRunning(true);
    try {
      const res = await testRulesFn({ data: { databaseId, test: input.value } });
      if (!res.ok) {
        setFormError(res.error);
        setResult(null);
        return;
      }
      setResult(res.result);
    } finally {
      setRunning(false);
    }
  }

  return (
    <Card className="h-fit">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <FlaskConical className="size-4 text-primary" />
          Rules Playground
        </CardTitle>
        <CardDescription>
          Simulate a request against the rules in the editor, including unpublished edits.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={handleRun} className="space-y-3 text-xs">
          <div className="flex gap-2">
            <SelectField
              aria-label="Method"
              size="sm"
              value={form.method}
              onValueChange={(next) => update({ method: next as RuleMethod })}
              className="w-28 font-mono"
              options={RULE_METHODS.map((m) => ({ value: m, label: m }))}
            />
            <Input
              aria-label="Document path"
              value={form.path}
              onChange={(e) => update({ path: e.target.value })}
              placeholder="users/alice/notes/n1"
              className="h-8 flex-1 font-mono text-xs"
            />
          </div>

          <CallerFields form={form} update={update} />

          <fieldset className="space-y-1.5">
            <label className="inline-flex cursor-pointer items-center gap-1.5 text-muted-foreground">
              <input
                type="checkbox"
                checked={form.documentExists}
                onChange={(e) => update({ documentExists: e.target.checked })}
                className="accent-primary"
              />
              Document exists (<code className="font-mono">resource.data</code>)
            </label>
            {form.documentExists && (
              <Textarea
                aria-label="resource.data"
                value={form.resourceJson}
                onChange={(e) => update({ resourceJson: e.target.value })}
                rows={4}
                className="min-h-20"
              />
            )}
          </fieldset>

          <fieldset className="space-y-1.5" disabled={!isWrite}>
            <legend className="text-muted-foreground">
              <code className="font-mono">request.resource.data</code>
              {!isWrite && " (create / update only)"}
            </legend>
            <Textarea
              aria-label="request.resource.data"
              value={form.requestJson}
              onChange={(e) => update({ requestJson: e.target.value })}
              rows={4}
              className="min-h-20"
            />
          </fieldset>

          {formError && <Alert variant="destructive">{formError}</Alert>}

          <Button type="submit" variant="outline" disabled={running}>
            {running ? (
              <>
                <Loader2 className="size-4 animate-spin" />
                <span>Running…</span>
              </>
            ) : (
              <>
                <Play className="size-4" />
                <span>Run</span>
              </>
            )}
          </Button>
        </form>

        {result && <PlaygroundResult result={result} onJump={onJump} />}
      </CardContent>
    </Card>
  );
}

function CallerFields({
  form,
  update,
}: {
  form: PlaygroundForm;
  update: (patch: Partial<PlaygroundForm>) => void;
}) {
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        <span className="w-14 shrink-0 text-muted-foreground">Caller</span>
        <SelectField
          aria-label="Caller"
          size="sm"
          value={form.caller}
          onValueChange={(next) => update({ caller: next as CallerMode })}
          className="flex-1"
          options={[
            { value: "me", label: "Me" },
            { value: "custom", label: "Custom org member" },
          ]}
        />
      </div>

      {form.caller === "custom" && (
        <div className="space-y-2 rounded-lg border border-border/80 bg-background/45 p-2.5">
          <div className="flex gap-2">
            <SelectField
              aria-label="Caller type"
              size="sm"
              value={form.callerType}
              onValueChange={(next) => update({ callerType: next === "agent" ? "agent" : "user" })}
              className="w-28"
              options={[
                { value: "user", label: "User" },
                { value: "agent", label: "Agent" },
              ]}
            />
            <Input
              aria-label="uid"
              value={form.uid}
              onChange={(e) => update({ uid: e.target.value })}
              placeholder="uid"
              className="h-8 flex-1 font-mono text-xs"
            />
          </div>
          <Input
            aria-label="Roles"
            value={form.roles}
            onChange={(e) => update({ roles: e.target.value })}
            placeholder="roles, comma separated"
            className="h-8 font-mono text-xs"
          />
          <p className="text-[11px] text-muted-foreground">
            All callers must be signed-in members of this organization.
          </p>
          <div className="grid grid-cols-2 gap-2">
            <Input
              aria-label="Session ID"
              value={form.sessionId}
              onChange={(e) => update({ sessionId: e.target.value })}
              placeholder="session id (optional)"
              className="h-8 font-mono text-xs"
            />
            <Input
              aria-label="Session agent ID"
              value={form.sessionAgentId}
              onChange={(e) => update({ sessionAgentId: e.target.value })}
              placeholder="session agent id"
              disabled={!form.sessionId.trim()}
              className="h-8 font-mono text-xs"
            />
          </div>
          <Input
            aria-label="Session participants"
            value={form.sessionParticipants}
            onChange={(e) => update({ sessionParticipants: e.target.value })}
            placeholder="session participants, comma separated"
            disabled={!form.sessionId.trim()}
            className="h-8 font-mono text-xs"
          />
        </div>
      )}
    </div>
  );
}

function PlaygroundResult({ result, onJump }: { result: RulesTestResult; onJump: JumpToLine }) {
  return (
    <div className="mt-4 space-y-2.5 border-t border-border pt-3 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant={result.allowed ? "success" : "destructive"} className="font-mono">
          {result.allowed ? "ALLOW" : "DENY"}
        </Badge>
        {result.bypass && <Badge variant="secondary">bypassed ({result.bypass})</Badge>}
      </div>

      {result.diagnostics.length > 0 && (
        <DiagnosticsList diagnostics={result.diagnostics} analyzing={false} onJump={onJump} />
      )}

      {result.evaluations.length > 0 ? (
        <ul className="divide-y divide-border/60 overflow-hidden rounded-lg border border-border">
          {result.evaluations.map((ev, idx) => (
            <EvaluationRow key={`${idx}-${ev.line}-${ev.match}`} evaluation={ev} onJump={onJump} />
          ))}
        </ul>
      ) : (
        !result.bypass &&
        result.diagnostics.length === 0 && (
          <p className="text-muted-foreground">
            No <code className="font-mono">allow</code> statement matched this request.
          </p>
        )
      )}
    </div>
  );
}

function EvaluationRow({
  evaluation,
  onJump,
}: {
  evaluation: AllowEvaluation;
  onJump: JumpToLine;
}) {
  const { line, column } = evaluation;
  const position = formatPosition(evaluation);
  return (
    <li>
      <button
        type="button"
        disabled={line === undefined}
        onClick={() => line !== undefined && onJump(line, column)}
        className="flex w-full flex-col gap-0.5 px-3 py-2 text-left transition-colors enabled:hover:bg-accent"
      >
        <span className="flex w-full items-center gap-2">
          {position && (
            <span className="shrink-0 font-mono text-muted-foreground tabular-nums">
              {position}
            </span>
          )}
          <span className="min-w-0 flex-1 truncate font-mono text-foreground">
            {evaluation.match.replace(DOCUMENTS_PREFIX, "") || "/"}
          </span>
          <Badge
            variant={evaluation.result ? "success" : "outline"}
            className="font-mono text-[10px]"
          >
            {evaluation.result ? "true" : "false"}
          </Badge>
        </span>
        <span className="font-mono text-[11px] text-muted-foreground">
          allow {evaluation.methods.join(", ")}
        </span>
        {evaluation.error && <span className="text-destructive">{evaluation.error}</span>}
      </button>
    </li>
  );
}
