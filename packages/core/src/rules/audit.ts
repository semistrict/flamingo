import {
  METHOD_EXPANSION,
  formatMatchPath,
  type RulesAllowStatement,
  type RulesExpr,
  type RulesMatchBlock,
  type SecurityAuditReport,
  type SecurityCheckItem,
} from "@flamingo/protocol";
import { compileRules, rulesDecide } from "./engine.ts";
import { UNKNOWN_SEGMENT } from "./values.ts";

/** A document in a collection that no rule names. */
const anyDocument = `${UNKNOWN_SEGMENT}/${UNKNOWN_SEGMENT}`;

/**
 * Security audit of a rules source (HTTP, Inspector & MCP `security_audit`). `defaults`: whether the
 * default rules hold where it says nothing.
 */
export function runSecurityAudit(source: string, { defaults = true }: { defaults?: boolean } = {}): SecurityAuditReport {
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

  const allows: Array<{ match: string; allow: RulesAllowStatement }> = [];
  const walk = (blocks: readonly RulesMatchBlock[], prefix: string) => {
    for (const block of blocks) {
      const match = prefix + formatMatchPath(block.segments);
      for (const allow of block.allows) allows.push({ match, allow });
      walk(block.matches, match);
    }
  };
  walk(compiled.rules.ast.matches, "");

  if (!defaults && !rulesDecide(compiled.rules, "list", anyDocument)) {
    checks.push({
      id: "rules.before_defaults",
      title: "Rules say who reads each collection",
      state: "warn",
      warning:
        "These rules are from before documents without a rule were readable to the whole organization. Such documents are still closed here, and open with the next change of the rules.",
      solution:
        "Before you change the rules, close what should stay private: `match /claims/{claim} { allow read: if false; }`, or `match /{document=**} { allow read: if false; }` for everything without a rule.",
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

  for (const { match, allow } of allows) {
    const line = allow.pos?.line;
    const methods = new Set<string>(allow.methods.flatMap((m) => METHOD_EXPANSION[m]));
    const writes = ["create", "update", "delete"].filter((m) => methods.has(m));
    const at = line ? { line } : {};

    if (isAlwaysTrue(allow.condition)) {
      if (writes.length > 0) {
        checks.push({
          id: `rules.open_write.${match}.${line ?? 0}`,
          title: `Restricted writes on ${match}`,
          state: "fail",
          target: match,
          ...at,
          warning: `'allow ${allow.methods.join(", ")}' on '${match}' lets every organization member ${writes.join("/")} documents without a role or ownership check.`,
          solution: "Require a team check (`request.auth.token.flamingo.teams.hasAny(['engineering'])`), a role check or an ownership check such as `resource.flamingo.owner_id == request.auth.uid`.",
        });
      }
      continue;
    }

    if (writes.length > 0 && allow.condition && isOnlySignedInCheck(allow.condition)) {
      checks.push({
        id: `rules.signed_in_write.${match}.${line ?? 0}`,
        title: `Role or ownership check on ${match}`,
        state: "warn",
        target: match,
        ...at,
        warning: `'${match}' allows writes for any organization member (\`request.auth != null\`) without a role or ownership check.`,
        solution: "Add a role check (e.g. `'editor' in request.auth.token.flamingo.roles`) or an ownership check (`resource.flamingo.owner_id == request.auth.uid`).",
      });
    }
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

/** `request.auth != null` (either operand order). */
function isOnlySignedInCheck(expr: RulesExpr): boolean {
  if (expr.kind !== "binary" || expr.op !== "!=") return false;
  const isAuth = (e: RulesExpr) =>
    e.kind === "member" && e.name === "auth" && e.object.kind === "ident" && e.object.name === "request";
  return (isAuth(expr.left) && expr.right.kind === "null") || (isAuth(expr.right) && expr.left.kind === "null");
}
