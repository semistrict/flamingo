import type { AllowConditionCheck, RulesExpr, RulesFunctionDecl, RulesSourcePos } from "@flamingo/protocol";
import { printExpr } from "./printer.ts";
import { callGlobal, callMethod, GLOBAL_FUNCTIONS, NAMESPACES } from "./stdlib.ts";
import {
  RulesDuration,
  RulesEvalError,
  RulesLimitError,
  RulesMap,
  RulesPath,
  RulesSet,
  RulesTimestamp,
  UNKNOWN_RULES_VALUE,
  UNKNOWN_SEGMENT,
  checkInt,
  isOfType,
  isUnknownValue,
  rulesCompare,
  rulesEquals,
  typeOf,
  type RulesValue,
  type WorkBudget,
} from "./values.ts";

export { UNKNOWN_SEGMENT } from "./values.ts";

/** Limits: expressions per evaluation, function call depth, and distinct documents read per request. */
export const MAX_EXPRESSIONS = 1_000;
export const MAX_CALL_DEPTH = 20;
export const MAX_DOCUMENT_ACCESS = 10;

/** The value a match wildcard binds for a path segment (`UNKNOWN_SEGMENT` binds an unknown). */
export function segmentValue(segment: string): RulesValue {
  return segment === UNKNOWN_SEGMENT ? UNKNOWN_RULES_VALUE : segment;
}

/** Reads documents for `get()`, `exists()`, `getAfter()`, and `existsAfter()`. */
export interface DocumentReader {
  /**
   * Resolve a document path (`/collection/docId/...`) to a `resource`
   * value, or `null` if the document does not exist.
   */
  read(path: RulesPath, after: boolean, pos: RulesSourcePos | undefined): RulesValue;
}

export interface DeclaredFunction {
  decl: RulesFunctionDecl;
  /** Scope where the function was declared (gives access to enclosing wildcards). */
  scope: Scope;
}

/** Lexical scope: variables plus user-declared functions, chained to the parent scope. */
export class Scope {
  private readonly vars = new Map<string, RulesValue>();
  private readonly functions = new Map<string, DeclaredFunction>();
  readonly parent: Scope | null;

  constructor(parent: Scope | null = null) {
    this.parent = parent;
  }

  define(name: string, value: RulesValue): this {
    this.vars.set(name, value);
    return this;
  }

  declare(decl: RulesFunctionDecl): this {
    this.functions.set(decl.name, { decl, scope: this });
    return this;
  }

  lookupVar(name: string): { found: true; value: RulesValue } | { found: false } {
    for (let s: Scope | null = this; s; s = s.parent) {
      if (s.vars.has(name)) return { found: true, value: s.vars.get(name)! };
    }
    return { found: false };
  }

  lookupFunction(name: string): DeclaredFunction | null {
    for (let s: Scope | null = this; s; s = s.parent) {
      const fn = s.functions.get(name);
      if (fn) return fn;
    }
    return null;
  }
}

/** Collection visits, materialized elements and regex VM steps across one request. */
export const MAX_RULES_WORK = 2_000_000;

class RequestWork implements WorkBudget {
  private remaining = MAX_RULES_WORK;

  charge(units: number): void {
    this.remaining -= units;
    if (this.remaining < 0) throw new RulesLimitError(`Exceeded the request limit of ${MAX_RULES_WORK} work units`);
  }
}

/** Expression and stack limits reset per document. Work is shared across a query. */
export class EvalBudget {
  expressions = 0;
  callDepth = 0;
  readonly work: WorkBudget;

  constructor(work: WorkBudget = new RequestWork()) {
    this.work = work;
  }
}

/**
 * `get()` / `exists()` accounting for one request: at most `MAX_DOCUMENT_ACCESS` distinct
 * documents, each read once (repeats are served from the cache). A query shares one across the
 * evaluations of all the documents it matches.
 */
export class DocumentAccess {
  readonly work = new RequestWork();
  private readonly cache = new Map<string, RulesValue>();

  read(reader: DocumentReader, path: RulesPath, after: boolean, pos: RulesSourcePos | undefined): RulesValue {
    const key = `${after ? "after" : "before"}:${path.toString()}`;
    if (this.cache.has(key)) return this.cache.get(key)!;
    if (this.cache.size >= MAX_DOCUMENT_ACCESS) {
      throw new RulesLimitError(
        `Exceeded the limit of ${MAX_DOCUMENT_ACCESS} documents read with get()/exists() per request`,
        pos,
      );
    }
    const doc = reader.read(path, after, pos);
    this.cache.set(key, doc);
    return doc;
  }
}

/**
 * Tree-walking evaluator. Errors are thrown as `RulesEvalError`; the logical operators
 * absorb errors (`error || true` is `true`, `error && false` is `false`).
 */
export class Evaluator {
  private readonly reader: DocumentReader;
  private readonly budget: EvalBudget;
  private readonly access: DocumentAccess;

  constructor(reader: DocumentReader, budget = new EvalBudget(), access = new DocumentAccess()) {
    this.reader = reader;
    this.budget = budget;
    this.access = access;
  }

  evaluate(expr: RulesExpr, scope: Scope): RulesValue {
    if (++this.budget.expressions > MAX_EXPRESSIONS) {
      throw new RulesLimitError(`Exceeded the limit of ${MAX_EXPRESSIONS} evaluated expressions`, expr.pos);
    }
    switch (expr.kind) {
      case "null":
        return null;
      case "bool":
      case "string":
        return expr.value;
      case "int":
        return BigInt(expr.value);
      case "float":
        return expr.value;
      case "list":
        return expr.items.map((item) => this.evaluate(item, scope));
      case "map": {
        const entries: Array<[string, RulesValue]> = [];
        for (const entry of expr.entries) {
          const key = this.evaluate(entry.key, scope);
          if (typeof key !== "string") {
            throw new RulesEvalError(`Map keys must be strings, got ${typeOf(key)}`, entry.key.pos);
          }
          entries.push([key, this.evaluate(entry.value, scope)]);
        }
        return new RulesMap(entries);
      }
      case "path":
        return this.evaluatePath(expr, scope);
      case "ident": {
        const found = scope.lookupVar(expr.name);
        if (!found.found) throw new RulesEvalError(`Unknown variable '${expr.name}'`, expr.pos);
        if (isUnknownValue(found.value)) {
          throw new RulesEvalError(`'${expr.name}' is not constrained by the query`, expr.pos);
        }
        return found.value;
      }
      case "member":
        return this.member(this.evaluate(expr.object, scope), expr.name, expr.pos);
      case "index":
        return this.index(this.evaluate(expr.object, scope), this.evaluate(expr.index, scope), expr.pos);
      case "slice":
        return this.slice(expr, scope);
      case "call":
        return this.call(expr, scope);
      case "unary": {
        const operand = this.evaluate(expr.operand, scope);
        if (expr.op === "!") {
          if (typeof operand !== "boolean") {
            throw new RulesEvalError(`Operator '!' requires a bool, got ${typeOf(operand)}`, expr.pos);
          }
          return !operand;
        }
        if (typeof operand === "bigint") return checkInt(-operand, expr.pos);
        if (typeof operand === "number") return -operand;
        if (operand instanceof RulesDuration) return new RulesDuration(-operand.nanos);
        throw new RulesEvalError(`Operator '-' requires a number, got ${typeOf(operand)}`, expr.pos);
      }
      case "is":
        return isOfType(this.evaluate(expr.operand, scope), expr.typeName);
      case "ternary": {
        const test = this.evaluate(expr.test, scope);
        if (typeof test !== "boolean") {
          throw new RulesEvalError(`Ternary condition must be a bool, got ${typeOf(test)}`, expr.test.pos);
        }
        return this.evaluate(test ? expr.consequent : expr.alternate, scope);
      }
      case "binary":
        return this.binary(expr, scope);
    }
  }

  /** Evaluate a condition: anything other than `true` (including errors) is a denial. */
  evaluateCondition(expr: RulesExpr, scope: Scope): { result: boolean; error?: RulesEvalError } {
    try {
      const value = this.evaluate(expr, scope);
      if (typeof value !== "boolean") {
        return {
          result: false,
          error: new RulesEvalError(`Condition evaluated to ${typeOf(value)}, expected bool`, expr.pos),
        };
      }
      return { result: value };
    } catch (err) {
      if (err instanceof RulesEvalError) return { result: false, error: err };
      throw err;
    }
  }

  /**
   * Evaluate a condition and, when it denies, trace which sub-condition or user-defined function
   * returned `false` (or errored). Used by `rules_test`.
   */
  evaluateConditionWithTrace(
    expr: RulesExpr,
    scope: Scope,
  ): { result: boolean; error?: RulesEvalError; checks?: AllowConditionCheck[] } {
    const outcome = this.evaluateCondition(expr, scope);
    if (outcome.result) return outcome;
    const checks = this.explainCondition(expr, scope, 0);
    return { ...outcome, ...(checks.length > 0 ? { checks } : {}) };
  }

  private explainCondition(expr: RulesExpr, scope: Scope, depth: number): AllowConditionCheck[] {
    if (depth > 8) return [];
    if (expr.kind === "binary" && expr.op === "&&") {
      const leftCheck = this.explainTerm(expr.left, scope, depth);
      if (!leftCheck.result) {
        return expr.left.kind === "binary" && expr.left.op === "&&" && leftCheck.details
          ? leftCheck.details
          : [leftCheck];
      }
      const leftItems =
        expr.left.kind === "binary" && expr.left.op === "&&" && leftCheck.details
          ? leftCheck.details
          : [leftCheck];
      const rightItems = this.explainCondition(expr.right, scope, depth);
      return [...leftItems, ...rightItems];
    }
    if (expr.kind === "binary" && expr.op === "||") {
      const leftCheck = this.explainTerm(expr.left, scope, depth);
      const rightCheck = this.explainTerm(expr.right, scope, depth);
      return [leftCheck, rightCheck];
    }
    return [this.explainTerm(expr, scope, depth)];
  }

  private explainTerm(expr: RulesExpr, scope: Scope, depth: number): AllowConditionCheck {
    const label = printExpr(expr);
    if (expr.kind === "binary" && (expr.op === "&&" || expr.op === "||")) {
      const outcome = this.evaluateCondition(expr, scope);
      if (outcome.result) return { expr: label, result: true };
      const details = this.explainCondition(expr, scope, depth + 1);
      return {
        expr: label,
        result: false,
        ...(outcome.error ? { error: outcome.error.message } : {}),
        ...(details.length > 0 ? { details } : {}),
      };
    }

    if (expr.kind === "unary" && expr.op === "!") {
      const outcome = this.evaluateCondition(expr, scope);
      if (outcome.result) return { expr: label, result: true };
      const inner = this.explainTerm(expr.operand, scope, depth + 1);
      return {
        expr: label,
        result: false,
        ...(outcome.error ? { error: outcome.error.message } : {}),
        ...(inner.fn ? { fn: inner.fn } : {}),
        details: [inner],
      };
    }

    if (expr.kind === "call" && expr.callee.kind === "ident") {
      const userFn = scope.lookupFunction(expr.callee.name);
      if (userFn) {
        return this.explainUserCall(expr, userFn, scope, depth);
      }
    }

    const outcome = this.evaluateCondition(expr, scope);
    return {
      expr: label,
      result: outcome.result,
      ...(outcome.error ? { error: outcome.error.message } : {}),
    };
  }

  private explainUserCall(
    expr: Extract<RulesExpr, { kind: "call" }>,
    fn: DeclaredFunction,
    callerScope: Scope,
    depth: number,
  ): AllowConditionCheck {
    const label = printExpr(expr);
    let evaluatedArgs: RulesValue[];
    try {
      evaluatedArgs = expr.args.map((a) => this.evaluate(a, callerScope));
    } catch (err) {
      if (err instanceof RulesEvalError) {
        return { expr: label, result: false, fn: fn.decl.name, error: err.message };
      }
      throw err;
    }

    if (this.budget.callDepth >= MAX_CALL_DEPTH) {
      return {
        expr: label,
        result: false,
        fn: fn.decl.name,
        error: `Exceeded maximum function call depth (${MAX_CALL_DEPTH})`,
      };
    }

    this.budget.callDepth++;
    try {
      const local = new Scope(fn.scope);
      for (let i = 0; i < fn.decl.params.length; i++) {
        local.define(fn.decl.params[i]!, evaluatedArgs[i]!);
      }
      for (const binding of fn.decl.lets) {
        local.define(binding.name, this.evaluate(binding.value, local));
      }
      const outcome = this.evaluateCondition(fn.decl.body, local);
      if (outcome.result) {
        return { expr: label, result: true, fn: fn.decl.name };
      }
      const details = depth < 6 ? this.explainCondition(fn.decl.body, local, depth + 1) : [];
      return {
        expr: label,
        result: false,
        fn: fn.decl.name,
        ...(outcome.error ? { error: outcome.error.message } : {}),
        ...(details.length > 0 ? { details } : {}),
      };
    } catch (err) {
      if (err instanceof RulesEvalError) {
        return { expr: label, result: false, fn: fn.decl.name, error: err.message };
      }
      throw err;
    } finally {
      this.budget.callDepth--;
    }
  }

  private evaluatePath(expr: Extract<RulesExpr, { kind: "path" }>, scope: Scope): RulesPath {
    const segments: string[] = [];
    for (const parts of expr.segments) {
      // `$(expr)` alone in a segment may expand to a multi-segment path.
      if (parts.length === 1 && parts[0]!.kind === "expr") {
        const value = this.evaluate(parts[0]!.expr, scope);
        if (value instanceof RulesPath) {
          if (value.segments.includes(UNKNOWN_SEGMENT)) {
            throw new RulesEvalError("Path contains a segment not constrained by the query", parts[0]!.expr.pos);
          }
          segments.push(...value.segments);
          continue;
        }
        segments.push(this.pathSegmentText(value, parts[0]!.expr.pos));
        continue;
      }
      let text = "";
      for (const part of parts) {
        text +=
          part.kind === "text" ? part.value : this.pathSegmentText(this.evaluate(part.expr, scope), part.expr.pos);
      }
      segments.push(text);
    }
    return new RulesPath(segments);
  }

  private pathSegmentText(value: RulesValue, pos: RulesSourcePos | undefined): string {
    if (typeof value === "string") {
      if (!value || value.includes("/")) {
        throw new RulesEvalError(`Invalid path segment '${value}'`, pos);
      }
      return value;
    }
    if (typeof value === "bigint") return String(value);
    throw new RulesEvalError(`Path interpolation requires a string, got ${typeOf(value)}`, pos);
  }

  private member(object: RulesValue, name: string, pos: RulesSourcePos | undefined): RulesValue {
    if (object instanceof RulesMap) {
      if (!object.has(name)) throw new RulesEvalError(`Property '${name}' is undefined on object`, pos);
      const value = object.get(name)!;
      if (isUnknownValue(value)) {
        throw new RulesEvalError(`Property '${name}' is not constrained by the query`, pos);
      }
      return value;
    }
    throw new RulesEvalError(`Cannot read property '${name}' of ${typeOf(object)}`, pos);
  }

  private index(object: RulesValue, index: RulesValue, pos: RulesSourcePos | undefined): RulesValue {
    if (object instanceof RulesMap) {
      if (typeof index !== "string") throw new RulesEvalError(`Map index must be a string`, pos);
      if (!object.has(index)) throw new RulesEvalError(`Key '${index}' is undefined on map`, pos);
      const value = object.get(index)!;
      if (isUnknownValue(value)) {
        throw new RulesEvalError(`Key '${index}' is not constrained by the query`, pos);
      }
      return value;
    }
    if (Array.isArray(object) || typeof object === "string" || object instanceof RulesPath) {
      if (typeof index !== "bigint") throw new RulesEvalError(`Index must be an int, got ${typeOf(index)}`, pos);
      if (typeof object === "string") this.budget.work.charge(object.length);
      const items = Array.isArray(object)
        ? object
        : typeof object === "string"
          ? [...object]
          : object.segments;
      const i = Number(index);
      if (i < 0 || i >= items.length) throw new RulesEvalError(`Index ${i} out of range`, pos);
      const value = items[i]!;
      if (object instanceof RulesPath && value === UNKNOWN_SEGMENT) {
        throw new RulesEvalError(`Path segment [${i}] is not constrained by the query`, pos);
      }
      return value;
    }
    throw new RulesEvalError(`Cannot index into ${typeOf(object)}`, pos);
  }

  private slice(expr: Extract<RulesExpr, { kind: "slice" }>, scope: Scope): RulesValue {
    const object = this.evaluate(expr.object, scope);
    const bound = (e: RulesExpr | null, fallback: number): number => {
      if (!e) return fallback;
      const v = this.evaluate(e, scope);
      if (typeof v !== "bigint") throw new RulesEvalError(`Range bound must be an int, got ${typeOf(v)}`, e.pos);
      return Number(v);
    };
    if (Array.isArray(object) || typeof object === "string") {
      if (typeof object === "string") this.budget.work.charge(object.length);
      const items = typeof object === "string" ? [...object] : object;
      const len = items.length;
      const start = bound(expr.start, 0);
      const end = bound(expr.end, len);
      if (start < 0 || end > len || start > end) {
        throw new RulesEvalError(`Range [${start}:${end}] out of bounds`, expr.pos);
      }
      this.budget.work.charge(end - start);
      return typeof object === "string" ? items.slice(start, end).join("") : object.slice(start, end);
    }
    throw new RulesEvalError(`Cannot take a range of ${typeOf(object)}`, expr.pos);
  }

  private call(expr: Extract<RulesExpr, { kind: "call" }>, scope: Scope): RulesValue {
    const { callee, pos } = expr;
    const args = () => expr.args.map((a) => this.evaluate(a, scope));

    if (callee.kind === "ident") {
      const userFn = scope.lookupFunction(callee.name);
      if (userFn) return this.callUser(userFn, args(), pos);
      if (callee.name === "get" || callee.name === "exists" || callee.name === "getAfter" || callee.name === "existsAfter") {
        return this.documentAccess(callee.name, args(), pos);
      }
      if (GLOBAL_FUNCTIONS.has(callee.name)) return callGlobal(callee.name, args(), pos, this.budget.work);
      throw new RulesEvalError(`Unknown function '${callee.name}'`, callee.pos);
    }

    if (callee.kind === "member") {
      const ns = callee.object;
      if (ns.kind === "ident" && NAMESPACES.has(ns.name) && !scope.lookupVar(ns.name).found) {
        return callGlobal(`${ns.name}.${callee.name}`, args(), pos, this.budget.work);
      }
      const receiver = this.evaluate(callee.object, scope);
      return callMethod(receiver, callee.name, args(), pos, this.budget.work);
    }

    throw new RulesEvalError("Expression is not callable", pos);
  }

  private callUser(fn: DeclaredFunction, args: RulesValue[], pos: RulesSourcePos | undefined): RulesValue {
    const { decl } = fn;
    if (args.length !== decl.params.length) {
      throw new RulesEvalError(
        `Function '${decl.name}' expects ${decl.params.length} argument(s), got ${args.length}`,
        pos,
      );
    }
    if (++this.budget.callDepth > MAX_CALL_DEPTH) {
      throw new RulesLimitError(`Exceeded the maximum function call depth of ${MAX_CALL_DEPTH}`, pos);
    }
    try {
      const local = new Scope(fn.scope);
      decl.params.forEach((p, i) => local.define(p, args[i]!));
      for (const binding of decl.lets) {
        local.define(binding.name, this.evaluate(binding.value, local));
      }
      return this.evaluate(decl.body, local);
    } finally {
      this.budget.callDepth--;
    }
  }

  private documentAccess(name: string, args: RulesValue[], pos: RulesSourcePos | undefined): RulesValue {
    if (args.length !== 1 || !(args[0] instanceof RulesPath)) {
      throw new RulesEvalError(`${name}() expects a single path argument`, pos);
    }
    const after = name === "getAfter" || name === "existsAfter";
    const doc = this.access.read(this.reader, args[0], after, pos);
    if (name.startsWith("exists")) return doc !== null;
    if (doc === null) throw new RulesEvalError(`Document '${args[0].toString()}' does not exist`, pos);
    return doc;
  }

  private binary(expr: Extract<RulesExpr, { kind: "binary" }>, scope: Scope): RulesValue {
    const { op, pos } = expr;
    if (op === "&&" || op === "||") return this.logical(expr, scope);

    const left = this.evaluate(expr.left, scope);
    const right = this.evaluate(expr.right, scope);
    switch (op) {
      case "==":
        return rulesEquals(left, right, this.budget.work);
      case "!=":
        return !rulesEquals(left, right, this.budget.work);
      case "<":
        return rulesCompare(left, right, pos, this.budget.work) < 0;
      case "<=":
        return rulesCompare(left, right, pos, this.budget.work) <= 0;
      case ">":
        return rulesCompare(left, right, pos, this.budget.work) > 0;
      case ">=":
        return rulesCompare(left, right, pos, this.budget.work) >= 0;
      case "in":
        return this.contains(right, left, pos);
      default:
        return arithmetic(op, left, right, pos, this.budget.work);
    }
  }

  private logical(expr: Extract<RulesExpr, { kind: "binary" }>, scope: Scope): boolean {
    const shortCircuit = expr.op === "||";
    const side = (e: RulesExpr): boolean | RulesEvalError => {
      try {
        const v = this.evaluate(e, scope);
        if (typeof v !== "boolean") {
          return new RulesEvalError(`Operator '${expr.op}' requires bool operands, got ${typeOf(v)}`, e.pos);
        }
        return v;
      } catch (err) {
        if (err instanceof RulesLimitError) throw err;
        if (err instanceof RulesEvalError) return err;
        throw err;
      }
    };
    const left = side(expr.left);
    if (left === shortCircuit) return shortCircuit;
    const right = side(expr.right);
    if (right === shortCircuit) return shortCircuit;
    if (left instanceof RulesEvalError) throw left;
    if (right instanceof RulesEvalError) throw right;
    return !shortCircuit;
  }

  private contains(container: RulesValue, item: RulesValue, pos: RulesSourcePos | undefined): boolean {
    if (container instanceof RulesMap) {
      if (typeof item !== "string") throw new RulesEvalError("Map membership requires a string key", pos);
      if (container.has(item)) {
        if (isUnknownValue(container.get(item))) {
          throw new RulesEvalError(`Key '${item}' is not constrained by the query`, pos);
        }
        return true;
      }
      if (container.partial) {
        throw new RulesEvalError(`Key '${item}' is not constrained by the query`, pos);
      }
      return false;
    }
    if (Array.isArray(container)) return container.some((v) => rulesEquals(v, item, this.budget.work));
    if (container instanceof RulesSet) return container.has(item, this.budget.work);
    throw new RulesEvalError(`Operator 'in' is not supported on ${typeOf(container)}`, pos);
  }
}

function arithmetic(op: string, left: RulesValue, right: RulesValue, pos: RulesSourcePos | undefined, work: WorkBudget): RulesValue {
  if (typeof left === "bigint" && typeof right === "bigint") {
    switch (op) {
      case "+":
        return checkInt(left + right, pos);
      case "-":
        return checkInt(left - right, pos);
      case "*":
        return checkInt(left * right, pos);
      case "/":
        if (right === 0n) throw new RulesEvalError("Division by zero", pos);
        return checkInt(left / right, pos);
      case "%":
        if (right === 0n) throw new RulesEvalError("Modulo by zero", pos);
        return left % right;
    }
  }
  if ((typeof left === "bigint" || typeof left === "number") && (typeof right === "bigint" || typeof right === "number")) {
    const x = Number(left);
    const y = Number(right);
    switch (op) {
      case "+":
        return x + y;
      case "-":
        return x - y;
      case "*":
        return x * y;
      case "/":
        return x / y;
      case "%":
        return x % y;
    }
  }
  if (op === "+") {
    if (typeof left === "string" && typeof right === "string") {
      work.charge(left.length + right.length);
      return left + right;
    }
    if (Array.isArray(left) && Array.isArray(right)) {
      work.charge(left.length + right.length);
      return left.concat(right);
    }
    if (left instanceof RulesTimestamp && right instanceof RulesDuration) {
      return new RulesTimestamp(left.epochNanos + right.nanos);
    }
    if (left instanceof RulesDuration && right instanceof RulesTimestamp) {
      return new RulesTimestamp(right.epochNanos + left.nanos);
    }
    if (left instanceof RulesDuration && right instanceof RulesDuration) {
      return new RulesDuration(left.nanos + right.nanos);
    }
  }
  if (op === "-") {
    if (left instanceof RulesTimestamp && right instanceof RulesDuration) {
      return new RulesTimestamp(left.epochNanos - right.nanos);
    }
    if (left instanceof RulesTimestamp && right instanceof RulesTimestamp) {
      return new RulesDuration(left.epochNanos - right.epochNanos);
    }
    if (left instanceof RulesDuration && right instanceof RulesDuration) {
      return new RulesDuration(left.nanos - right.nanos);
    }
  }
  throw new RulesEvalError(`Operator '${op}' is not supported on ${typeOf(left)} and ${typeOf(right)}`, pos);
}
