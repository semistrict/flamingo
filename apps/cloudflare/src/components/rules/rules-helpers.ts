import {
  type RuleMethod,
  type RulesDiagnostic,
  type RulesetAst,
  type RulesTestInput,
} from "@flamingo/protocol";
import {
  compileRules,
  parseRules,
  RulesSyntaxError,
  type RulesHighlightKind,
} from "@flamingo/core";

export const ANALYSIS_DEBOUNCE_MS = 250;
export const LINE_HEIGHT_PX = 20;
export const INDENT = "  ";

/** Request to move the editor caret to a source position; `seq` re-triggers the same line. */
export interface RevealRequest {
  line: number;
  column?: number;
  seq: number;
}

export type JumpToLine = (line: number, column?: number) => void;

export interface RulesAnalysis {
  diagnostics: RulesDiagnostic[];
  /** Parsed AST; available whenever the source is syntactically valid. */
  ast: RulesetAst | null;
}

export interface PublishFailure {
  /** Source that was rejected; the failure is shown only while the editor still holds it. */
  source: string;
  error: string;
  diagnostics: RulesDiagnostic[];
}

export const TOKEN_CLASS: Record<RulesHighlightKind, string> = {
  plain: "text-foreground",
  comment: "text-muted-foreground/70",
  keyword: "text-pink-600 dark:text-pink-400",
  method: "text-cyan-700 dark:text-cyan-300",
  type: "text-amber-700 dark:text-yellow-300",
  builtin: "text-violet-700 dark:text-violet-300",
  function: "text-sky-700 dark:text-sky-300",
  property: "text-indigo-700 dark:text-indigo-200",
  string: "text-emerald-700 dark:text-emerald-300",
  number: "text-amber-700 dark:text-amber-300",
  boolean: "text-amber-700 dark:text-amber-300",
  path: "text-teal-700 dark:text-teal-300",
  wildcard: "text-orange-700 dark:text-orange-300",
  operator: "text-pink-600/85 dark:text-pink-300/85",
  punctuation: "text-muted-foreground",
};

export function analyzeRules(source: string): RulesAnalysis {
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

export function formatPosition({
  line,
  column,
}: {
  line?: number;
  column?: number;
}): string | null {
  if (line === undefined) return null;
  return column === undefined ? `${line}` : `${line}:${column}`;
}

/** Character offset of a 1-based line/column, clamped to the line's length. */
export function offsetOf(text: string, line: number, column = 1): number {
  const lines = text.split("\n");
  const preceding = lines.slice(0, Math.max(line, 1) - 1);
  const offset = preceding.reduce((sum, l) => sum + l.length + 1, 0);
  const lineLength = lines[preceding.length]?.length ?? 0;
  return Math.min(offset + Math.min(Math.max(column - 1, 0), lineLength), text.length);
}

/* ------------------------------ Playground form helpers ------------------------------ */

export type CallerMode = "me" | "custom";

export interface PlaygroundForm {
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

export const INITIAL_PLAYGROUND_FORM: PlaygroundForm = {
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

export const WRITE_METHODS: ReadonlySet<RuleMethod> = new Set(["create", "update"]);

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

function splitList(raw: string): string[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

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

export function buildTestInput(form: PlaygroundForm, source: string): Parsed<RulesTestInput> {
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
