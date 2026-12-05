import {
  METHOD_EXPANSION,
  RESERVED_PAGES_COLLECTION,
  formatMatchPath,
  type RulesAllowStatement,
  type RulesExpr,
  type RulesMatchBlock,
  type SecurityAuditReport,
  type SecurityCheckItem,
} from "@flamingo/protocol";
import { compileRules } from "./engine.ts";

const PAGES_PREFIX = `/${RESERVED_PAGES_COLLECTION}/`;
/** A single top-level recursive wildcard (`match /{document=**}`) covers every document. */
const CATCH_ALL_RE = /^\/\{[A-Za-z_][A-Za-z0-9_]*=\*\*\}$/;

/** Security audit of a rules source (HTTP, Inspector & MCP `security_audit`). */
export function runSecurityAudit(source: string): SecurityAuditReport {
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
        solution: "Fix the rules source and validate it with rules_plan.",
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

  if (allows.length === 0) {
    checks.push({
      id: "rules.deny_all",
      title: "Rules grant access",
      state: "warn",
      warning: "No allow statements: every request except those of database owners/developers is denied.",
      solution: "Add match blocks with allow statements for the collections your app and agents use.",
    });
  }

  for (const { match, allow } of allows) {
    const line = allow.pos?.line;
    const methods = new Set<string>(allow.methods.flatMap((m) => METHOD_EXPANSION[m]));
    const writes = ["create", "update", "delete"].filter((m) => methods.has(m));
    const reads = ["get", "list"].filter((m) => methods.has(m));
    const at = line ? { line } : {};

    if (isAlwaysTrue(allow.condition)) {
      if (writes.length > 0) {
        checks.push({
          id: `rules.open_write.${match}.${line ?? 0}`,
          title: `Restricted writes on ${match}`,
          state: "fail",
          target: match,
          ...at,
          warning: `'allow ${allow.methods.join(", ")}' on '${match}' lets anyone, including anonymous callers, ${writes.join("/")} documents.`,
          solution: "Require a condition such as `request.auth.token.flamingo.org_member == true` or an ownership check.",
        });
      }
      if (reads.length > 0 && !match.startsWith(PAGES_PREFIX)) {
        const isCatchAll = CATCH_ALL_RE.test(match);
        checks.push({
          id: `rules.public_read.${match}.${line ?? 0}`,
          title: `Public reads on ${match}`,
          state: isCatchAll ? "fail" : "warn",
          target: match,
          ...at,
          warning: `'allow ${allow.methods.join(", ")}' on '${match}' exposes documents to unauthenticated callers.`,
          solution: "If this data is private, require `request.auth != null` plus an organization or ownership check.",
        });
      }
      continue;
    }

    if (writes.length > 0 && allow.condition && isOnlySignedInCheck(allow.condition)) {
      checks.push({
        id: `rules.signed_in_write.${match}.${line ?? 0}`,
        title: `Organization-scoped writes on ${match}`,
        state: "warn",
        target: match,
        ...at,
        warning: `'${match}' allows writes for any signed-in principal (\`request.auth != null\`), even outside the organization.`,
        solution: "Use `request.auth.token.flamingo.org_member == true`, a role check, or an ownership check.",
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
