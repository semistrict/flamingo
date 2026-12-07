import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { useServerFn } from "@tanstack/react-start";
import {
  Braces,
  CheckCircle2,
  FileCode,
  FlaskConical,
  Loader2,
  Play,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Upload,
} from "lucide-react";
import {
  RULE_METHODS,
  type ActiveRulesBundle,
  type FullTextEncryptionReport,
  type FullTextFieldsEntry,
  type AllowEvaluation,
  type RuleMethod,
  type RulesDiagnostic,
  type RulesetAst,
  type RulesTestInput,
  type RulesTestResult,
  type SecurityAuditReport,
  type SecurityCheckItem,
} from "@flamingo/protocol";
import {
  compileRules,
  parseRules,
  RulesSyntaxError,
  tokenizeRulesByLine,
  type RulesHighlightKind,
} from "@flamingo/core";
import {
  applyInspectorRules,
  runInspectorAudit,
  testInspectorRules,
} from "@/server/inspector-fns.ts";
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
import { Textarea } from "@/components/ui/textarea";
import { toastManager } from "@/components/ui/toast";
import { CopyButton } from "@/components/copy-button";
import { cn } from "@/lib/utils";

const ANALYSIS_DEBOUNCE_MS = 250;
const LINE_HEIGHT_PX = 20;
const INDENT = "  ";

/** Request to move the editor caret to a source position; `seq` re-triggers the same line. */
interface RevealRequest {
  line: number;
  column?: number;
  seq: number;
}

type JumpToLine = (line: number, column?: number) => void;

/* ------------------------------ Analysis ------------------------------ */

interface RulesAnalysis {
  diagnostics: RulesDiagnostic[];
  /** Parsed AST; available whenever the source is syntactically valid. */
  ast: RulesetAst | null;
}

function analyzeRules(source: string): RulesAnalysis {
  const compiled = compileRules(source);
  if (compiled.ok) return { diagnostics: [], ast: compiled.rules.ast };
  return { diagnostics: compiled.diagnostics, ast: parseOrNull(source) };
}

function parseOrNull(source: string): RulesetAst | null {
  try {
    return parseRules(source);
  } catch (err) {
    if (err instanceof RulesSyntaxError) return null;
    throw err;
  }
}

function useDebouncedValue<T>(value: T, delayMs: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delayMs);
    return () => clearTimeout(timer);
  }, [value, delayMs]);
  return debounced;
}

function formatPosition({ line, column }: { line?: number; column?: number }): string | null {
  if (line === undefined) return null;
  return column === undefined ? `${line}` : `${line}:${column}`;
}

/* ------------------------------ Rules editor ------------------------------ */

interface PublishFailure {
  /** Source that was rejected; the failure is shown only while the editor still holds it. */
  source: string;
  error: string;
  diagnostics: RulesDiagnostic[];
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
            Security Rules evaluated on every request. Database <code className="font-mono text-foreground">owner</code> /{" "}
            <code className="font-mono text-foreground">developer</code> roles bypass rules.
          </CardDescription>
        </CardHeader>

        <CardContent className="space-y-3">
          {published.fullTextEncryption && <FullTextEncryptionNotice report={published.fullTextEncryption} />}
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

/**
 * The fields the database's full-text index stores unencrypted (the deliberate exception to
 * encryption the rules allowlist), and what Flamingo changed in those entries when the database
 * started encrypting its data, until the rules are next applied.
 */
function FullTextEncryptionNotice({ report }: { report: FullTextEncryptionReport }) {
  const entries = (list: FullTextFieldsEntry[]) => (
    <ul className="mt-1 space-y-0.5">
      {list.map((e) => (
        <li key={e.index} className="font-mono text-xs break-all">
          {e.match}: {e.fields.join(", ")}
        </li>
      ))}
    </ul>
  );
  const marker = <code className="font-mono text-xs text-foreground">unencrypted: true</code>;
  return (
    <Alert>
      <div className="flex min-w-0 items-start gap-2">
        <ShieldAlert className="mt-0.5 size-4 shrink-0 text-amber-300" />
        <div className="min-w-0 space-y-2 text-muted-foreground">
          {report.unencrypted.length > 0 && (
            <div>
              This database encrypts its data, except these fields&apos; text, which its full-text index stores
              unencrypted for search ({marker}):
              {entries(report.unencrypted)}
            </div>
          )}
          {report.marked && report.marked.length > 0 && (
            <div>
              Flamingo added {marker} to these entries when this database started encrypting its data, so search keeps
              working with exactly the text it indexed before. Remove an entry (or some of its fields) to stop storing
              that text unencrypted:
              {entries(report.marked)}
            </div>
          )}
          {report.removed && report.removed.length > 0 && (
            <div>
              Flamingo removed these entries without {marker}, which this database ignored (nothing was indexed for
              them). Add them back with {marker} to search those fields, stored unencrypted:
              {entries(report.removed)}
            </div>
          )}
        </div>
      </div>
    </Alert>
  );
}

interface SegmentedToggleProps<T extends string> {
  value: T;
  onChange: (value: T) => void;
  options: Array<{ value: T; label: string; icon: ReactNode }>;
}

function SegmentedToggle<T extends string>({ value, onChange, options }: SegmentedToggleProps<T>) {
  return (
    <div className="inline-flex rounded-md border border-border bg-background/70 p-0.5">
      {options.map((opt) => (
        <button
          key={opt.value}
          type="button"
          aria-pressed={opt.value === value}
          onClick={() => onChange(opt.value)}
          className={cn(
            "inline-flex items-center gap-1 rounded px-2.5 py-1 text-xs font-medium transition-colors",
            opt.value === value
              ? "bg-primary/15 text-foreground"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          {opt.icon}
          {opt.label}
        </button>
      ))}
    </div>
  );
}

/* ------------------------------ Code editor ------------------------------ */

const TOKEN_CLASS: Record<RulesHighlightKind, string> = {
  plain: "text-foreground",
  comment: "text-muted-foreground/70",
  keyword: "text-pink-400",
  method: "text-cyan-300",
  type: "text-yellow-300",
  builtin: "text-violet-300",
  function: "text-sky-300",
  property: "text-indigo-200",
  string: "text-emerald-300",
  number: "text-amber-300",
  boolean: "text-amber-300",
  path: "text-teal-300",
  wildcard: "text-orange-300",
  operator: "text-pink-300/85",
  punctuation: "text-muted-foreground",
};

/** Character offset of a 1-based line/column, clamped to the line's length. */
function offsetOf(text: string, line: number, column = 1): number {
  const lines = text.split("\n");
  const preceding = lines.slice(0, Math.max(line, 1) - 1);
  const offset = preceding.reduce((sum, l) => sum + l.length + 1, 0);
  const lineLength = lines[preceding.length]?.length ?? 0;
  return Math.min(offset + Math.min(Math.max(column - 1, 0), lineLength), text.length);
}

interface CodeEditorProps {
  value: string;
  onChange: (value: string) => void;
  errorLines: ReadonlySet<number>;
  reveal: RevealRequest | null;
  className?: string;
}

/** Syntax-highlighted monospace editor with a line-number gutter, Tab indentation, and line reveal. */
function CodeEditor({ value, onChange, errorLines, reveal, className }: CodeEditorProps) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const gutterInnerRef = useRef<HTMLDivElement>(null);
  const highlightRef = useRef<HTMLPreElement>(null);
  const pendingCaret = useRef<number | null>(null);
  const [revealedLine, setRevealedLine] = useState<number | null>(null);

  const highlightedLines = useMemo(() => tokenizeRulesByLine(value), [value]);

  function syncScroll(el: HTMLTextAreaElement) {
    if (gutterInnerRef.current) {
      gutterInnerRef.current.style.transform = `translate3d(0, ${-el.scrollTop}px, 0)`;
    }
    if (highlightRef.current) {
      highlightRef.current.style.transform = `translate3d(${-el.scrollLeft}px, ${-el.scrollTop}px, 0)`;
    }
  }

  // Restore the caret after a programmatic edit and keep layers aligned when text length changes.
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    if (pendingCaret.current !== null) {
      el.setSelectionRange(pendingCaret.current, pendingCaret.current);
      pendingCaret.current = null;
    }
    syncScroll(el);
  }, [value]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!reveal || !el) return;
    const offset = offsetOf(el.value, reveal.line, reveal.column);
    el.focus();
    el.setSelectionRange(offset, offset);
    el.scrollTop = Math.max(0, (reveal.line - 1) * LINE_HEIGHT_PX - el.clientHeight / 3);
    syncScroll(el);
    setRevealedLine(reveal.line);
  }, [reveal]);

  function edit(next: string) {
    setRevealedLine(null);
    onChange(next);
  }

  function handleKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key !== "Tab" || e.shiftKey || e.altKey || e.ctrlKey || e.metaKey) return;
    e.preventDefault();
    const { selectionStart, selectionEnd } = e.currentTarget;
    pendingCaret.current = selectionStart + INDENT.length;
    edit(value.slice(0, selectionStart) + INDENT + value.slice(selectionEnd));
  }

  return (
    <div
      className={cn(
        "flex h-[20rem] overflow-hidden rounded-lg border border-input bg-background/85 font-mono text-xs focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/40 sm:h-[30rem]",
        className,
      )}
      style={{ lineHeight: `${LINE_HEIGHT_PX}px` }}
    >
      <div
        aria-hidden
        className="shrink-0 overflow-hidden border-r border-border bg-muted/40 text-right text-muted-foreground select-none"
      >
        <div ref={gutterInnerRef} className="pt-2 pb-8 will-change-transform">
          {highlightedLines.map((_, idx) => {
            const line = idx + 1;
            return (
              <div
                key={line}
                className={cn(
                  "min-w-10 px-2 tabular-nums",
                  errorLines.has(line) && "bg-destructive/15 text-destructive",
                  line === revealedLine && "bg-primary/20 text-foreground",
                )}
              >
                {line}
              </div>
            );
          })}
        </div>
      </div>
      <div className="relative min-w-0 flex-1 overflow-hidden">
        <div
          aria-hidden
          className="pointer-events-none absolute inset-0 overflow-hidden select-none"
        >
          <pre
            ref={highlightRef}
            className="m-0 w-max min-w-full py-2 font-mono text-xs tracking-normal whitespace-pre will-change-transform [font-variant-ligatures:none] [tab-size:2]"
            style={{ lineHeight: `${LINE_HEIGHT_PX}px` }}
          >
            {highlightedLines.map((tokens, idx) => {
              const line = idx + 1;
              return (
                <div
                  key={line}
                  style={{ height: `${LINE_HEIGHT_PX}px` }}
                  className={cn(
                    "px-3",
                    errorLines.has(line) && "bg-destructive/10",
                    line === revealedLine && "bg-primary/15",
                  )}
                >
                  {tokens.length === 0
                    ? "\u200b"
                    : tokens.map((token, ti) =>
                        token.kind === "plain" ? (
                          <span key={ti} className="text-foreground">
                            {token.text}
                          </span>
                        ) : (
                          <span key={ti} className={TOKEN_CLASS[token.kind]}>
                            {token.text}
                          </span>
                        ),
                      )}
                </div>
              );
            })}
          </pre>
        </div>
        <textarea
          ref={textareaRef}
          value={value}
          onChange={(e) => edit(e.target.value)}
          onKeyDown={handleKeyDown}
          onScroll={(e) => syncScroll(e.currentTarget)}
          spellCheck={false}
          autoCapitalize="off"
          autoComplete="off"
          autoCorrect="off"
          wrap="off"
          aria-label="Security rules source"
          style={{ lineHeight: `${LINE_HEIGHT_PX}px` }}
          className="relative z-10 block h-full w-full resize-none overflow-auto bg-transparent px-3 py-2 font-mono text-xs tracking-normal whitespace-pre text-transparent caret-foreground outline-none [font-variant-ligatures:none] [tab-size:2] selection:bg-primary/30 selection:text-transparent"
        />
      </div>
    </div>
  );
}

function DiagnosticsList({
  diagnostics,
  analyzing,
  onJump,
}: {
  diagnostics: RulesDiagnostic[];
  analyzing: boolean;
  onJump: JumpToLine;
}) {
  if (diagnostics.length === 0) {
    return (
      <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
        {analyzing ? (
          <>
            <Loader2 className="size-3 animate-spin" />
            Checking…
          </>
        ) : (
          <>
            <CheckCircle2 className="size-3 text-primary" />
            No problems
          </>
        )}
      </p>
    );
  }
  return (
    <ul className="divide-y divide-border/60 overflow-hidden rounded-lg border border-destructive/40 bg-destructive/10 text-xs">
      {diagnostics.map((d, idx) => {
        const position = formatPosition(d);
        return (
          <li key={`${idx}-${position}-${d.message}`}>
            <button
              type="button"
              disabled={d.line === undefined}
              onClick={() => d.line !== undefined && onJump(d.line, d.column)}
              className="flex w-full items-baseline gap-2 px-3 py-1.5 text-left text-foreground transition-colors enabled:hover:bg-destructive/10"
            >
              {position && (
                <span className="shrink-0 font-mono text-destructive tabular-nums">{position}</span>
              )}
              <span>{d.message}</span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

const JSON_TOKEN_RE =
  /("(?:\\u[0-9a-fA-F]{4}|\\[^u]|[^\\"])*")(\s*:)?|\b(?:true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|[{}[\],:]/g;

function highlightJson(json: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  let lastIndex = 0;
  let key = 0;
  for (const match of json.matchAll(JSON_TOKEN_RE)) {
    const start = match.index ?? 0;
    if (start > lastIndex) nodes.push(json.slice(lastIndex, start));
    const full = match[0];
    if (match[1] !== undefined) {
      if (match[2] !== undefined) {
        nodes.push(
          <span key={key++} className={TOKEN_CLASS.property}>
            {match[1]}
          </span>,
        );
        nodes.push(
          <span key={key++} className={TOKEN_CLASS.punctuation}>
            {match[2]}
          </span>,
        );
      } else {
        nodes.push(
          <span key={key++} className={TOKEN_CLASS.string}>
            {match[1]}
          </span>,
        );
      }
    } else if (full === "true" || full === "false" || full === "null") {
      nodes.push(
        <span key={key++} className={TOKEN_CLASS.boolean}>
          {full}
        </span>,
      );
    } else if (/^-?\d/.test(full)) {
      nodes.push(
        <span key={key++} className={TOKEN_CLASS.number}>
          {full}
        </span>,
      );
    } else {
      nodes.push(
        <span key={key++} className={TOKEN_CLASS.punctuation}>
          {full}
        </span>,
      );
    }
    lastIndex = start + full.length;
  }
  if (lastIndex < json.length) nodes.push(json.slice(lastIndex));
  return nodes;
}

function AstView({ ast }: { ast: RulesetAst | null }) {
  const json = useMemo(() => (ast ? JSON.stringify(ast, null, 2) : null), [ast]);
  const highlighted = useMemo(() => (json ? highlightJson(json) : null), [json]);

  if (!json || !highlighted) {
    return (
      <div className="flex h-[30rem] items-center justify-center rounded-lg border border-dashed border-border bg-background/40 p-6 text-center text-xs text-muted-foreground">
        Fix syntax errors to view the JSON AST.
      </div>
    );
  }
  return (
    <div className="relative">
      <CopyButton value={json} label="Copy JSON" className="absolute top-2 right-4 z-10" />
      <pre className="h-[30rem] overflow-auto rounded-lg border border-input bg-background/85 px-3 py-2 font-mono text-xs leading-5 text-foreground">
        {highlighted}
      </pre>
    </div>
  );
}

/* ------------------------------ Rules Playground ------------------------------ */

type CallerMode = "me" | "custom";

interface PlaygroundForm {
  method: RuleMethod;
  path: string;
  caller: CallerMode;
  callerType: "user" | "agent";
  uid: string;
  roles: string;
  sessionId: string;
  sessionAgentId: string;
  sessionParticipants: string;
  documentExists: boolean;
  resourceJson: string;
  requestJson: string;
}

const INITIAL_FORM: PlaygroundForm = {
  method: "get",
  path: "",
  caller: "me",
  callerType: "user",
  uid: "",
  roles: "",
  sessionId: "",
  sessionAgentId: "",
  sessionParticipants: "",
  documentExists: false,
  resourceJson: "{\n  \n}",
  requestJson: "{\n  \n}",
};

const WRITE_METHODS: ReadonlySet<RuleMethod> = new Set(["create", "update"]);

function splitList(raw: string): string[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

function parseJsonObject(raw: string, label: string): Parsed<Record<string, unknown>> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return { ok: false, error: `${label}: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: `${label} must be a JSON object.` };
  }
  return { ok: true, value: parsed as Record<string, unknown> };
}

function buildAuth(form: PlaygroundForm): Parsed<RulesTestInput["auth"]> {
  if (form.caller === "me") return { ok: true, value: undefined };
  const uid = form.uid.trim();
  if (!uid) return { ok: false, error: "Custom caller needs a uid." };
  const sessionId = form.sessionId.trim();
  const agentId = form.sessionAgentId.trim();
  if (sessionId && !agentId) return { ok: false, error: "Session needs an agent ID." };
  return {
    ok: true,
    value: {
      principalType: form.callerType,
      uid,
      roles: splitList(form.roles),
      session: sessionId
        ? { id: sessionId, agentId, participants: splitList(form.sessionParticipants) }
        : null,
    },
  };
}

function buildTestInput(form: PlaygroundForm, source: string): Parsed<RulesTestInput> {
  const path = form.path.trim().replace(/^\/+|\/+$/g, "");
  if (!path) return { ok: false, error: "Enter a document path, e.g. users/alice." };

  const auth = buildAuth(form);
  if (!auth.ok) return auth;

  let resource: RulesTestInput["resource"] = null;
  if (form.documentExists) {
    const data = parseJsonObject(form.resourceJson, "resource.data");
    if (!data.ok) return data;
    resource = { data: data.value };
  }

  let requestData: RulesTestInput["requestData"] = null;
  if (WRITE_METHODS.has(form.method)) {
    const data = parseJsonObject(form.requestJson, "request.resource.data");
    if (!data.ok) return data;
    requestData = data.value;
  }

  return {
    ok: true,
    value: { method: form.method, path, rules: source, auth: auth.value, resource, requestData },
  };
}

const SELECT_CLASS =
  "h-9 rounded-lg border border-input bg-background/80 px-2 text-base text-foreground focus-visible:border-ring focus-visible:outline-none sm:h-8 sm:text-xs";

function RulesPlayground({
  databaseId,
  source,
  onJump,
}: {
  databaseId: string;
  source: string;
  onJump: JumpToLine;
}) {
  const testRulesFn = useServerFn(testInspectorRules);
  const [form, setForm] = useState<PlaygroundForm>(INITIAL_FORM);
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
            <select
              aria-label="Method"
              value={form.method}
              onChange={(e) => update({ method: e.target.value as RuleMethod })}
              className={cn(SELECT_CLASS, "font-mono")}
            >
              {RULE_METHODS.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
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
      <label className="flex items-center gap-2">
        <span className="w-14 shrink-0 text-muted-foreground">Caller</span>
        <select
          value={form.caller}
          onChange={(e) => update({ caller: e.target.value as CallerMode })}
          className={cn(SELECT_CLASS, "flex-1")}
        >
          <option value="me">Me</option>
          <option value="custom">Custom org member</option>
        </select>
      </label>

      {form.caller === "custom" && (
        <div className="space-y-2 rounded-lg border border-border/80 bg-background/45 p-2.5">
          <div className="flex gap-2">
            <select
              aria-label="Caller type"
              value={form.callerType}
              onChange={(e) => update({ callerType: e.target.value === "agent" ? "agent" : "user" })}
              className={SELECT_CLASS}
            >
              <option value="user">User</option>
              <option value="agent">Agent</option>
            </select>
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

const DOCUMENTS_PREFIX = /^\/databases\/\{[^}]+\}\/documents/;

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

function EvaluationRow({ evaluation, onJump }: { evaluation: AllowEvaluation; onJump: JumpToLine }) {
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
            <span className="shrink-0 font-mono text-muted-foreground tabular-nums">{position}</span>
          )}
          <span className="min-w-0 flex-1 truncate font-mono text-foreground">
            {evaluation.match.replace(DOCUMENTS_PREFIX, "") || "/"}
          </span>
          <Badge variant={evaluation.result ? "success" : "outline"} className="font-mono text-[10px]">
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

/* ------------------------------ Security audit ------------------------------ */

const AUDIT_STATE: Record<
  SecurityAuditReport["state"],
  { toast: string; summary: string; alert: "success" | "default" | "destructive" }
> = {
  pass: { toast: "Passed", summary: "All security checks passed", alert: "success" },
  warn: { toast: "Warnings", summary: "Security audit passed with warnings", alert: "default" },
  fail: { toast: "Issues found", summary: "Security audit flagged potential exposure", alert: "destructive" },
};

const CHECK_BADGE: Record<SecurityCheckItem["state"], "success" | "secondary" | "destructive"> = {
  pass: "success",
  warn: "secondary",
  fail: "destructive",
};

function SecurityAuditPanel({ databaseId, onJump }: { databaseId: string; onJump: JumpToLine }) {
  const runAuditFn = useServerFn(runInspectorAudit);
  const [running, setRunning] = useState(false);
  const [report, setReport] = useState<SecurityAuditReport | null>(null);

  async function handleRun() {
    if (running) return;
    setRunning(true);
    try {
      const res = await runAuditFn({ data: { databaseId } });
      if (!res.ok) {
        toastManager.add({ title: "Security audit failed", description: res.error, type: "error" });
        return;
      }
      setReport(res.report);
      toastManager.add({
        title: `Security audit: ${AUDIT_STATE[res.report.state].toast}`,
        type: res.report.state === "fail" ? "error" : "success",
      });
    } finally {
      setRunning(false);
    }
  }

  return (
    <Card className="h-fit">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <ShieldCheck className="size-4 text-primary" />
          Security Audit
        </CardTitle>
        <CardDescription>
          Checks the published rules for public writes, public reads, and other risky conditions.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <Button variant="outline" onClick={handleRun} disabled={running}>
          {running ? (
            <>
              <Loader2 className="size-4 animate-spin" />
              <span>Auditing…</span>
            </>
          ) : (
            <>
              <ShieldCheck className="size-4" />
              <span>Run Security Audit</span>
            </>
          )}
        </Button>

        {report && (
          <div className="space-y-2.5 pt-1">
            <Alert variant={AUDIT_STATE[report.state].alert}>
              <div className="font-medium">{AUDIT_STATE[report.state].summary}</div>
            </Alert>
            <div className="space-y-2">
              {report.checks.map((check) => (
                <AuditCheck key={check.id} check={check} onJump={onJump} />
              ))}
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function AuditCheck({ check, onJump }: { check: SecurityCheckItem; onJump: JumpToLine }) {
  const { line, target } = check;
  return (
    <div className="rounded-lg border border-border bg-background/70 p-3 text-xs">
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 font-medium text-foreground">
          {check.state === "pass" ? (
            <CheckCircle2 className="size-3.5 text-primary" />
          ) : (
            <ShieldAlert className="size-3.5 text-destructive" />
          )}
          {check.title}
        </span>
        <Badge variant={CHECK_BADGE[check.state]}>{check.state}</Badge>
      </div>
      {(line !== undefined || target) && (
        <div className="mt-1 flex flex-wrap items-center gap-2 font-mono text-[11px] text-muted-foreground">
          {line !== undefined && (
            <button
              type="button"
              onClick={() => onJump(line)}
              className="text-primary hover:underline"
            >
              Line {line}
            </button>
          )}
          {target && <span>Target: {target}</span>}
        </div>
      )}
      {check.warning && <p className="mt-1 text-muted-foreground">{check.warning}</p>}
      {check.solution && (
        <p className="mt-1 font-mono text-[11px] text-primary">Fix: {check.solution}</p>
      )}
    </div>
  );
}
