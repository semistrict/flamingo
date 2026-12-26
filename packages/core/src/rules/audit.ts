import {
  METHOD_EXPANSION,
  formatMatchPath,
  type RulesAllowStatement,
  type RulesExpr,
  type RuleMethod,
  type RulesMatchBlock,
  type RulesPathPatternSegment,
  type SecurityAuditReport,
  type SecurityCheckItem,
} from "@flamingo/protocol";
import { compileRules, rulesDecide } from "./engine.ts";
import { UNKNOWN_SEGMENT } from "./values.ts";

/** A document in a collection that no rule names. */
const anyDocument = `${UNKNOWN_SEGMENT}/${UNKNOWN_SEGMENT}`;

const WRITES: ReadonlySet<RuleMethod> = new Set(["create", "update", "delete"]);

export interface SecurityAuditContext {
  /** Whether documents the rules say nothing about follow the default rules. */
  defaults?: boolean;
  /** Whether outside APIs and bindings do too. */
  invokeDefault?: boolean;
  /** Paths of the site's outside APIs and bindings, such as `flamingo:apis/github`. */
  invocable?: readonly string[];
}

/** Security audit of a rules source (HTTP, Inspector & MCP `security_audit`), as the site it is for applies it. */
export function runSecurityAudit(
  source: string,
  { defaults = true, invokeDefault = defaults, invocable = [] }: SecurityAuditContext = {},
): SecurityAuditReport {
  const checks: SecurityCheckItem[] = [];
  const compiled = compileRules(source);

  if (!compiled.ok) {
    for (const d of compiled.diagnostics) {
      checks.push({
        id: `rules.compile.${d.line ?? 0}.${d.column ?? 0}`,
        title: "Rules compile",
        state: "fail",
        ...(d.line ? { line: d.line } : {}),
        warning: d.message,
        solution: "Fix the rules source and validate it with rules_inspect({ action: 'plan' }).",
      });
    }
    return report(checks);
  }

  const allows: Array<{ path: RulesPathPatternSegment[]; allow: RulesAllowStatement }> = [];
  const walk = (blocks: readonly RulesMatchBlock[], outer: readonly RulesPathPatternSegment[]) => {
    for (const block of blocks) {
      const path = [...outer, ...block.segments];
      for (const allow of block.allows) allows.push({ path, allow });
      walk(block.matches, path);
    }
  };
  walk(compiled.rules.ast.matches, []);

  if (!defaults && !rulesDecide(compiled.rules, "list", anyDocument)) {
    checks.push({
      id: "rules.before_defaults",
      title: "Rules say who reads each collection",
      state: "warn",
      warning:
        "These rules are from before everyone who can open the site could read documents without a rule. Such documents are still closed here, and open with the next change of the rules.",
      solution:
        "Before you change the rules, close what should stay private: `match /claims/{claim} { allow read: if false; }`, or `match /{document=**} { allow read: if false; }` for everything without a rule.",
    });
  }

  for (const path of invokeDefault ? [] : invocable) {
    if (rulesDecide(compiled.rules, "invoke", path)) continue;
    checks.push({
      id: `rules.before_invoke_default.${path}`,
      title: `Rules say who uses ${path}`,
      state: "warn",
      target: path,
      warning: `These rules are from before everyone who can open the site could use an outside API or a binding without a rule. Only owners use '${path}' here, until the next change of the rules opens it.`,
      solution: `Before you change the rules, close it if it should stay with the owners: \`match /${path} { allow invoke: if false; }\`.`,
    });
  }

  if (allows.length === 0 && !defaults) {
    checks.push({
      id: "rules.deny_all",
      title: "Rules grant access",
      state: "warn",
      warning: "No allow statements: every request except those of database owners is denied.",
      solution: "Add match blocks with allow statements for the collections your app and agents use.",
    });
  }

  for (const { path, allow } of allows) {
    if (!coversEverything(path) || !isAlwaysTrue(allow.condition)) continue;
    const match = formatMatchPath(path);
    const writes = [...new Set(allow.methods.flatMap((m) => METHOD_EXPANSION[m]))].filter((m) => WRITES.has(m));
    if (writes.length === 0) continue;
    const line = allow.pos?.line;
    checks.push({
      id: `rules.open_write.${match}.${line ?? 0}`,
      title: "Writes opened collection by collection",
      state: "warn",
      target: match,
      ...(line ? { line } : {}),
      warning: `'allow ${allow.methods.join(", ")}' on '${match}' lets everyone who can open the site ${writes.join("/")} every document, those of collections you add later included.`,
      solution: "Name the collections everyone may write, such as `match /tasks/{id} { allow write: if true; }`. The site's editors and owners write the others.",
    });
  }

  if (checks.length === 0) {
    checks.push({ id: "audit.clean", title: "Rules compile and pass baseline security checks", state: "pass" });
  }
  return report(checks);
}

function report(checks: SecurityCheckItem[]): SecurityAuditReport {
  const state = checks.some((c) => c.state === "fail") ? "fail" : checks.some((c) => c.state === "warn") ? "warn" : "pass";
  return { version: "3.0.0", state, checks };
}

function isAlwaysTrue(condition: RulesExpr | null): boolean {
  return condition === null || (condition.kind === "bool" && condition.value);
}

/** Whether a pattern matches every document: nothing but a recursive wildcard. */
function coversEverything(path: readonly RulesPathPatternSegment[]): boolean {
  return path.length === 1 && path[0]!.kind === "recursive";
}
