import {
  METHOD_EXPANSION,
  type AllowEvaluation,
  type RulesDiagnostic,
  formatMatchPath,
  type AllowMethod,
  type RulesAllowStatement,
  type RulesExpr,
  type RulesFunctionDecl,
  type RulesMatchBlock,
  type RulesPathPatternSegment,
  type RuleMethod,
  type RulesetAst,
  type RulesSourcePos,
} from "@flamingo/protocol";
import {
  DocumentAccess,
  EvalBudget,
  Evaluator,
  Scope,
  segmentValue,
  UNKNOWN_SEGMENT,
  type DocumentReader,
} from "./evaluate.ts";
import { parseRules, RulesSyntaxError } from "./parser.ts";
import { printExpr } from "./printer.ts";
import { DOCUMENT_FUNCTIONS, GLOBAL_FUNCTIONS, NAMESPACED_FUNCTIONS, NAMESPACES } from "./stdlib.ts";
import { RulesLimitError, RulesMap, RulesPath, type RulesTimestamp, type RulesValue } from "./values.ts";

/** A parsed and statically validated ruleset, ready for evaluation. */
export class CompiledRules {
  readonly source: string;
  readonly ast: RulesetAst;
  constructor(source: string, ast: RulesetAst) {
    this.source = source;
    this.ast = ast;
  }
}

export type CompileResult =
  | { ok: true; rules: CompiledRules; diagnostics: [] }
  | { ok: false; rules: null; diagnostics: RulesDiagnostic[] };

const GLOBAL_VARIABLES = ["request", "resource"];

/** Parse and statically validate Security Rules source. */
export function compileRules(source: string): CompileResult {
  let ast: RulesetAst;
  try {
    ast = parseRules(source);
  } catch (err) {
    if (err instanceof RulesSyntaxError) {
      return {
        ok: false,
        rules: null,
        diagnostics: [{ message: err.message.replace(/ \(line \d+, column \d+\)$/, ""), line: err.line, column: err.column }],
      };
    }
    throw err;
  }
  const diagnostics = new StaticChecker().check(ast);
  if (diagnostics.length > 0) return { ok: false, rules: null, diagnostics };
  return { ok: true, rules: new CompiledRules(source, ast), diagnostics: [] };
}

/** Static scope analysis: unknown variables/functions, arity, duplicate names, required structure. */
class StaticChecker {
  private readonly diagnostics: RulesDiagnostic[] = [];

  private error(message: string, pos: RulesSourcePos | undefined): void {
    this.diagnostics.push(pos ? { message, line: pos.line, column: pos.column } : { message });
  }

  check(ast: RulesetAst): RulesDiagnostic[] {
    const root = new StaticScope(null, GLOBAL_VARIABLES);
    this.checkFunctions(ast.functions, root);
    for (const block of ast.matches) this.checkMatch(block, root);
    return this.diagnostics;
  }

  private checkFunctions(functions: RulesFunctionDecl[], scope: StaticScope): void {
    for (const fn of functions) {
      if (scope.functions.has(fn.name)) this.error(`Function '${fn.name}' is already declared in this scope`, fn.pos);
      scope.functions.set(fn.name, fn.params.length);
    }
    for (const fn of functions) {
      const local = new StaticScope(scope, []);
      for (const param of fn.params) {
        if (local.vars.has(param)) this.error(`Duplicate parameter '${param}' in function '${fn.name}'`, fn.pos);
        local.vars.add(param);
      }
      for (const binding of fn.lets) {
        this.checkExpr(binding.value, local);
        local.vars.add(binding.name);
      }
      this.checkExpr(fn.body, local);
    }
  }

  private checkMatch(block: RulesMatchBlock, parent: StaticScope): void {
    const scope = new StaticScope(parent, []);
    for (const seg of block.segments) {
      if (seg.kind === "literal") continue;
      if (parent.hasVar(seg.name)) {
        this.error(`Wildcard '{${seg.name}}' shadows a variable from an enclosing scope`, block.pos);
      }
      scope.vars.add(seg.name);
    }
    this.checkFunctions(block.functions, scope);
    for (const allow of block.allows) {
      if (allow.condition) this.checkExpr(allow.condition, scope);
    }
    for (const child of block.matches) this.checkMatch(child, scope);
  }

  private checkExpr(expr: RulesExpr, scope: StaticScope): void {
    switch (expr.kind) {
      case "null":
      case "bool":
      case "int":
      case "float":
      case "string":
        return;
      case "list":
        expr.items.forEach((e) => this.checkExpr(e, scope));
        return;
      case "map":
        expr.entries.forEach((e) => {
          this.checkExpr(e.key, scope);
          this.checkExpr(e.value, scope);
        });
        return;
      case "path":
        for (const parts of expr.segments) {
          for (const part of parts) if (part.kind === "expr") this.checkExpr(part.expr, scope);
        }
        return;
      case "ident":
        if (!scope.hasVar(expr.name)) this.error(`Unknown variable '${expr.name}'`, expr.pos);
        return;
      case "member":
        this.checkExpr(expr.object, scope);
        return;
      case "index":
        this.checkExpr(expr.object, scope);
        this.checkExpr(expr.index, scope);
        return;
      case "slice":
        this.checkExpr(expr.object, scope);
        if (expr.start) this.checkExpr(expr.start, scope);
        if (expr.end) this.checkExpr(expr.end, scope);
        return;
      case "unary":
        this.checkExpr(expr.operand, scope);
        return;
      case "is":
        this.checkExpr(expr.operand, scope);
        return;
      case "binary":
        this.checkExpr(expr.left, scope);
        this.checkExpr(expr.right, scope);
        return;
      case "ternary":
        this.checkExpr(expr.test, scope);
        this.checkExpr(expr.consequent, scope);
        this.checkExpr(expr.alternate, scope);
        return;
      case "call":
        this.checkCall(expr, scope);
        return;
    }
  }

  private checkCall(expr: Extract<RulesExpr, { kind: "call" }>, scope: StaticScope): void {
    expr.args.forEach((a) => this.checkExpr(a, scope));
    const { callee } = expr;
    if (callee.kind === "ident") {
      const userArity = scope.functionArity(callee.name);
      if (userArity !== null) {
        if (userArity !== expr.args.length) {
          this.error(
            `Function '${callee.name}' expects ${userArity} argument(s), got ${expr.args.length}`,
            expr.pos,
          );
        }
        return;
      }
      if (!DOCUMENT_FUNCTIONS.has(callee.name) && !GLOBAL_FUNCTIONS.has(callee.name)) {
        this.error(`Unknown function '${callee.name}'`, callee.pos);
      }
      return;
    }
    if (callee.kind === "member") {
      const ns = callee.object;
      if (ns.kind === "ident" && NAMESPACES.has(ns.name) && !scope.hasVar(ns.name)) {
        if (!NAMESPACED_FUNCTIONS.has(`${ns.name}.${callee.name}`)) {
          this.error(`Unknown function '${ns.name}.${callee.name}'`, callee.pos);
        }
        return;
      }
      this.checkExpr(callee.object, scope);
      return;
    }
    this.error("Expression is not callable", expr.pos);
  }
}

class StaticScope {
  readonly parent: StaticScope | null;
  readonly vars: Set<string>;
  readonly functions = new Map<string, number>();
  constructor(parent: StaticScope | null, vars: string[]) {
    this.parent = parent;
    this.vars = new Set(vars);
  }
  hasVar(name: string): boolean {
    for (let s: StaticScope | null = this; s; s = s.parent) if (s.vars.has(name)) return true;
    return false;
  }
  functionArity(name: string): number | null {
    for (let s: StaticScope | null = this; s; s = s.parent) {
      const arity = s.functions.get(name);
      if (arity !== undefined) return arity;
    }
    return null;
  }
}

/* ----------------------------- Evaluation ----------------------------- */

export interface RulesRequest {
  method: RuleMethod;
  /** Document path, e.g. `users/usr_1/notes/n1`. */
  path: string;
  /** `request.auth`: `null` or `{ uid, token }`. */
  auth: RulesValue;
  /** `resource`: the stored document (or `null` when absent). */
  resource: RulesValue;
  /** `request.resource`: the document as it would exist after a create/update. */
  requestResource: RulesValue;
  time: RulesTimestamp;
  /** `request.query` for `list` requests. */
  query?: RulesValue;
}

export interface RulesDecision {
  allowed: boolean;
  evaluations: AllowEvaluation[];
  /** A work limit cut evaluation short: an inconclusive result must count as a denial. */
  exhausted?: boolean;
}

interface MatchedAllow {
  allow: RulesAllowStatement;
  scope: Scope;
  match: string;
}

/** Rules `path` value of a document, e.g. `/users/usr_1`. */
export function documentRulesPath(docPath: string): RulesPath {
  return RulesPath.parse(docPath);
}

/**
 * Evaluate a request against compiled rules: every `allow` statement for
 * the request method in every match block that matches the full path is OR-ed; no match denies.
 */
export function evaluateRules(
  rules: CompiledRules,
  request: RulesRequest,
  reader: DocumentReader,
  /** Shared across evaluations that make up one request (a query's documents); fresh by default. */
  access: DocumentAccess = new DocumentAccess(),
  opts?: { trace?: boolean },
): RulesDecision {
  const docPath = documentRulesPath(request.path);
  const root = rootScope(rules, request, docPath);

  const candidates: MatchedAllow[] = [];
  try {
    collectMatchingAllows(rules.ast.matches, docPath.segments, root, "", request.method, candidates, { bindings: 0 });
  } catch (err) {
    if (!(err instanceof MatchLimitExceeded)) throw err;
    return {
      allowed: false,
      evaluations: [{ match: "/", methods: [], result: false, error: err.message }],
      exhausted: true,
    };
  }

  return evaluateCandidates(candidates, new Evaluator(reader, new EvalBudget(access.work), access), opts?.trace === true);
}

/** What a query that matched no documents could have matched: a collection group or a subtree. */
export type QuerySpan = { kind: "group"; collectionId: string } | { kind: "subtree"; prefix: string };

/**
 * Statically evaluate `allow list` across every representative path a collection-group or subtree
 * query span overlaps. Requires at least one overlapping path and requires EVERY overlapping path
 * to evaluate to `allowed: true` so a permissive rule on one collection cannot mask a restricted
 * collection in the same span.
 */
export function evaluateListForSpan(
  rules: CompiledRules,
  span: QuerySpan,
  request: Omit<RulesRequest, "method" | "path" | "resource" | "requestResource"> & { resource?: RulesValue },
  reader: DocumentReader,
  access: DocumentAccess = new DocumentAccess(),
): RulesDecision {
  const repPaths = collectSpanRepresentativePaths(rules.ast.matches, span);
  if (repPaths.length === 0) {
    return { allowed: false, evaluations: [] };
  }

  let lastEvaluations: AllowEvaluation[] = [];
  for (const segments of repPaths) {
    const decision = evaluateRules(
      rules,
      {
        ...request,
        method: "list",
        path: segments.join("/"),
        resource: request.resource ?? null,
        requestResource: null,
      },
      reader,
      access,
    );
    lastEvaluations = decision.evaluations;
    if (decision.exhausted || !decision.allowed) {
      return decision;
    }
  }
  return { allowed: true, evaluations: lastEvaluations };
}

function collectRulePatterns(
  blocks: readonly RulesMatchBlock[],
  prefix: readonly RulesPathPatternSegment[],
  out: RulesPathPatternSegment[][],
): void {
  for (const block of blocks) {
    const full = [...prefix, ...block.segments];
    if (block.allows.length > 0) out.push(full);
    collectRulePatterns(block.matches, full, out);
  }
}

function collectSpanRepresentativePaths(
  blocks: readonly RulesMatchBlock[],
  span: QuerySpan,
): string[][] {
  const patterns: RulesPathPatternSegment[][] = [];
  collectRulePatterns(blocks, [], patterns);

  const byPath = new Map<string, string[]>();
  const addPath = (segments: string[]) => {
    if (segments.length >= 2 && segments.length % 2 === 0) {
      byPath.set(segments.join("/"), segments);
    }
  };

  const prefixSegs =
    span.kind === "subtree" ? (span.prefix === "*" || span.prefix === "" ? [] : span.prefix.split("/")) : [];

  for (const pattern of patterns) {
    const recIdx = pattern.findIndex((seg) => seg.kind === "recursive");
    if (recIdx === -1) {
      if (pattern.length < 2 || pattern.length % 2 !== 0) continue;
      if (span.kind === "group") {
        const colSeg = pattern[pattern.length - 2]!;
        if (colSeg.kind === "literal" && colSeg.value !== span.collectionId) continue;
        const rep = pattern.map((seg, i) => {
          if (i === pattern.length - 2) return span.collectionId;
          if (i % 2 === 0 && seg.kind === "literal") return seg.value;
          return UNKNOWN_SEGMENT;
        });
        addPath(rep);
      } else {
        if (pattern.length < prefixSegs.length) continue;
        let compatible = true;
        for (let i = 0; i < prefixSegs.length; i++) {
          const seg = pattern[i]!;
          if (seg.kind === "literal" && seg.value !== prefixSegs[i]) {
            compatible = false;
            break;
          }
        }
        if (!compatible) continue;
        const rep = pattern.map((seg, i) => {
          if (i < prefixSegs.length) return prefixSegs[i]!;
          if (i % 2 === 0 && seg.kind === "literal") return seg.value;
          return UNKNOWN_SEGMENT;
        });
        addPath(rep);
      }
      continue;
    }

    const head = pattern.slice(0, recIdx);
    const tail = pattern.slice(recIdx + 1);
    if (span.kind === "group") {
      if (tail.length >= 2) {
        const tailCol = tail[tail.length - 2]!;
        if (tailCol.kind === "literal" && tailCol.value !== span.collectionId) continue;
      }
      const hasLiteralHead = head.some((seg) => seg.kind === "literal");
      if (hasLiteralHead) {
        const anchored = head.map((seg, i) => (i % 2 === 0 && seg.kind === "literal" ? seg.value : UNKNOWN_SEGMENT));
        if (anchored.length % 2 === 1) anchored.push(UNKNOWN_SEGMENT);
        addPath([...anchored, span.collectionId, UNKNOWN_SEGMENT]);
      }
    } else {
      let compatible = true;
      for (let i = 0; i < Math.min(head.length, prefixSegs.length); i++) {
        const seg = head[i]!;
        if (seg.kind === "literal" && seg.value !== prefixSegs[i]) {
          compatible = false;
          break;
        }
      }
      if (!compatible) continue;
      const tailLiteralsBeyondPrefix = head.slice(prefixSegs.length).some((seg) => seg.kind === "literal");
      if (tailLiteralsBeyondPrefix) {
        const anchored = head.map((seg, i) => {
          if (i < prefixSegs.length) return prefixSegs[i]!;
          return i % 2 === 0 && seg.kind === "literal" ? seg.value : UNKNOWN_SEGMENT;
        });
        if (anchored.length % 2 === 1) anchored.push(UNKNOWN_SEGMENT);
        if (anchored.length === 0) anchored.push(UNKNOWN_SEGMENT, UNKNOWN_SEGMENT);
        addPath(anchored);
        addPath([...anchored, UNKNOWN_SEGMENT, UNKNOWN_SEGMENT]);
      }
    }
  }

  // Always include generic path shapes across the span up to rule depth + 2 so uncovered sibling
  // collections or deeper subcollections cannot pass statically and leak via per-record denial.
  for (const segments of spanPaths(span, maxPatternDepth(blocks) + 2)) {
    addPath(segments);
  }

  return [...byPath.values()];
}

/** Longest chain of path-pattern segments through nested match blocks. */
function maxPatternDepth(blocks: readonly RulesMatchBlock[]): number {
  return Math.max(0, ...blocks.map((b) => b.segments.length + maxPatternDepth(b.matches)));
}

/**
 * Representative document paths of a span, as segments with unknown IDs: every document depth up
 * to what the rules can tell apart (a deeper path only matches what a recursive wildcard
 * already matches at a shallower one).
 */
function spanPaths(span: QuerySpan, ruleDepth: number): string[][] {
  const maxLength = Math.min(64, ruleDepth + 2 + ((ruleDepth + 2) % 2));
  const unknown = (n: number) => Array.from({ length: n }, () => UNKNOWN_SEGMENT);
  const paths: string[][] = [];
  if (span.kind === "group") {
    for (let length = 2; length <= maxLength; length += 2) paths.push([...unknown(length - 2), span.collectionId, UNKNOWN_SEGMENT]);
    return paths;
  }
  const prefix = span.prefix === "*" || span.prefix === "" ? [] : span.prefix.split("/");
  // A document prefix is itself in its subtree.
  for (let length = Math.max(prefix.length, 1); length <= Math.max(maxLength, prefix.length + 2); length++) {
    if (length % 2 === 0) paths.push([...prefix, ...unknown(length - prefix.length)]);
  }
  return paths;
}

function rootScope(rules: CompiledRules, request: RulesRequest, docPath: RulesPath): Scope {
  const requestFields: Array<[string, RulesValue]> = [
    ["auth", request.auth],
    ["method", request.method],
    ["path", docPath],
    ["time", request.time],
  ];
  if (request.method === "create" || request.method === "update") {
    requestFields.push(["resource", request.requestResource]);
  }
  if (request.query !== undefined) requestFields.push(["query", request.query]);
  const root = new Scope().define("request", new RulesMap(requestFields)).define("resource", request.resource);
  for (const fn of rules.ast.functions) root.declare(fn);
  return root;
}

/** OR the candidates' conditions in order, recording each evaluation, until one holds. */
function evaluateCandidates(
  candidates: readonly MatchedAllow[],
  evaluator: Evaluator,
  trace = false,
): RulesDecision {
  const evaluations: AllowEvaluation[] = [];
  for (const candidate of candidates) {
    const { allow } = candidate;
    const outcome: {
      result: boolean;
      error?: import("./values.ts").RulesEvalError;
      checks?: AllowEvaluation["checks"];
    } = allow.condition
      ? trace
        ? evaluator.evaluateConditionWithTrace(allow.condition, candidate.scope)
        : evaluator.evaluateCondition(allow.condition, candidate.scope)
      : { result: true };
    evaluations.push({
      match: candidate.match,
      methods: allow.methods,
      ...(allow.pos ? { line: allow.pos.line, column: allow.pos.column } : {}),
      result: outcome.result,
      ...(outcome.error ? { error: outcome.error.message } : {}),
      ...(trace && allow.condition ? { condition: printExpr(allow.condition) } : {}),
      ...(outcome.checks ? { checks: outcome.checks } : {}),
    });
    if (outcome.error instanceof RulesLimitError) return { allowed: false, evaluations, exhausted: true };
    if (outcome.result) return { allowed: true, evaluations };
  }
  return { allowed: false, evaluations };
}

/**
 * Most ways a path may bind to match patterns in one request. Recursive wildcards (`{x=**}`) bind
 * at every split point and nested ones multiply, so matching itself needs a budget: past it, the
 * request is denied.
 */
export const MAX_MATCH_BINDINGS = 1_000;

class MatchLimitExceeded extends Error {
  constructor() {
    super(`Exceeded the limit of ${MAX_MATCH_BINDINGS} ways to match the path (nested {name=**} wildcards)`);
  }
}

function collectMatchingAllows(
  blocks: readonly RulesMatchBlock[],
  segments: readonly string[],
  parentScope: Scope,
  parentPath: string,
  method: RuleMethod,
  out: MatchedAllow[],
  budget: { bindings: number },
): void {
  for (const block of blocks) {
    const matchPath = parentPath + formatMatchPath(block.segments);
    for (const bound of bindPattern(block.segments, segments, budget)) {
      const scope = new Scope(parentScope);
      for (const [name, value] of bound.bindings) scope.define(name, value);
      for (const fn of block.functions) scope.declare(fn);
      if (bound.rest.length === 0) {
        for (const allow of block.allows) {
          if (allow.methods.some((m) => METHOD_EXPANSION[m].includes(method))) {
            out.push({ allow, scope, match: matchPath });
          }
        }
      }
      collectMatchingAllows(block.matches, bound.rest, scope, matchPath, method, out, budget);
    }
  }
}

interface PatternBinding {
  bindings: Array<[string, RulesValue]>;
  /** Unconsumed path segments, matched against nested blocks. */
  rest: readonly string[];
}

/**
 * Match a block's path pattern against a prefix of `segments`, returning every way it matches.
 * v2 semantics: `{x=**}` binds a path of zero or more segments, so every split point is a
 * candidate; whatever the pattern leaves unconsumed is matched against nested blocks.
 */
function bindPattern(
  pattern: readonly RulesPathPatternSegment[],
  segments: readonly string[],
  budget: { bindings: number },
): PatternBinding[] {
  const bindings: Array<[string, RulesValue]> = [];
  for (let p = 0; p < pattern.length; p++) {
    const seg = pattern[p]!;
    if (seg.kind === "recursive") {
      const tail = pattern.slice(p + 1);
      const from = p;
      const results: PatternBinding[] = [];
      for (let end = from; end + tail.length <= segments.length; end++) {
        // Every split tried costs budget, matched or not.
        if (++budget.bindings > MAX_MATCH_BINDINGS) throw new MatchLimitExceeded();
        for (const tailMatch of bindPattern(tail, segments.slice(end), budget)) {
          if (++budget.bindings > MAX_MATCH_BINDINGS) throw new MatchLimitExceeded();
          results.push({
            bindings: [...bindings, [seg.name, new RulesPath(segments.slice(from, end))], ...tailMatch.bindings],
            rest: tailMatch.rest,
          });
        }
      }
      return results;
    }
    const actual = segments[p];
    if (actual === undefined) return [];
    if (seg.kind === "literal") {
      if (seg.value !== actual) return [];
    } else {
      bindings.push([seg.name, segmentValue(actual)]);
    }
  }
  if (++budget.bindings > MAX_MATCH_BINDINGS) throw new MatchLimitExceeded();
  return [{ bindings, rest: segments.slice(pattern.length) }];
}
