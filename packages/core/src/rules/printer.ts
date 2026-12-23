import type { RulesBinaryOp, RulesExpr } from "@flamingo/protocol";

const PREC = {
  ternary: 1,
  or: 2,
  and: 3,
  relation: 4,
  additive: 5,
  multiplicative: 6,
  unary: 7,
  postfix: 8,
  primary: 9,
} as const;

function binaryPrec(op: RulesBinaryOp): number {
  switch (op) {
    case "||":
      return PREC.or;
    case "&&":
      return PREC.and;
    case "+":
    case "-":
      return PREC.additive;
    case "*":
    case "/":
    case "%":
      return PREC.multiplicative;
    default:
      return PREC.relation;
  }
}

function precOf(expr: RulesExpr): number {
  switch (expr.kind) {
    case "ternary":
      return PREC.ternary;
    case "binary":
      return binaryPrec(expr.op);
    case "is":
      return PREC.relation;
    case "unary":
      return PREC.unary;
    case "member":
    case "index":
    case "slice":
    case "call":
      return PREC.postfix;
    case "int":
    case "float":
      // Negative numeric literals print with a leading '-', which binds like unary minus.
      return expr.value < 0 || Object.is(expr.value, -0) ? PREC.unary : PREC.primary;
    default:
      return PREC.primary;
  }
}

/** Print `expr`, parenthesizing when its precedence is below `min`. */
function printAt(expr: RulesExpr, min: number): string {
  const text = printExpr(expr);
  return precOf(expr) < min ? `(${text})` : text;
}

/** Print a single Security Rules expression (used for `rules_test` condition traces). */
export function printExpr(expr: RulesExpr): string {
  switch (expr.kind) {
    case "null":
      return "null";
    case "bool":
      return String(expr.value);
    case "int":
      return String(expr.value);
    case "float":
      return Number.isInteger(expr.value) ? expr.value.toFixed(1) : String(expr.value);
    case "string":
      return quote(expr.value);
    case "list":
      return `[${expr.items.map(printExpr).join(", ")}]`;
    case "map":
      return `{${expr.entries.map((e) => `${printExpr(e.key)}: ${printExpr(e.value)}`).join(", ")}}`;
    case "path":
      return expr.segments
        .map((parts) => `/${parts.map((p) => (p.kind === "text" ? p.value : `$(${printExpr(p.expr)})`)).join("")}`)
        .join("");
    case "ident":
      return expr.name;
    case "member":
      return `${printAt(expr.object, PREC.postfix)}.${expr.name}`;
    case "index":
      return `${printAt(expr.object, PREC.postfix)}[${printExpr(expr.index)}]`;
    case "slice":
      return `${printAt(expr.object, PREC.postfix)}[${expr.start ? printExpr(expr.start) : ""}:${
        expr.end ? printExpr(expr.end) : ""
      }]`;
    case "call":
      return `${printAt(expr.callee, PREC.postfix)}(${expr.args.map(printExpr).join(", ")})`;
    case "unary":
      return `${expr.op}${printAt(expr.operand, PREC.unary)}`;
    case "is":
      return `${printAt(expr.operand, PREC.relation)} is ${expr.typeName}`;
    case "binary": {
      const prec = binaryPrec(expr.op);
      return `${printAt(expr.left, prec)} ${expr.op} ${printAt(expr.right, prec + 1)}`;
    }
    case "ternary":
      return `${printAt(expr.test, PREC.or)} ? ${printExpr(expr.consequent)} : ${printExpr(expr.alternate)}`;
  }
}

function quote(value: string): string {
  let out = "'";
  for (const ch of value) {
    switch (ch) {
      case "\\":
        out += "\\\\";
        break;
      case "'":
        out += "\\'";
        break;
      case "\n":
        out += "\\n";
        break;
      case "\r":
        out += "\\r";
        break;
      case "\t":
        out += "\\t";
        break;
      default:
        out += ch;
    }
  }
  return `${out}'`;
}
