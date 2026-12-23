import { z } from "zod";

/**
 * AST types of the Flamingo Security Rules language.
 *
 * The `.rules` text DSL (committed in Git as `flamingo.rules`) is the sole input form;
 * the parser produces these AST types for compilation and evaluation.
 */

export interface RulesSourcePos {
  line: number;
  column: number;
}

/** Rules request methods. `invoke` is calling an installed outside API or binding. */
export const RuleMethodSchema = z.enum(["get", "list", "create", "update", "delete", "invoke"]);
export type RuleMethod = z.infer<typeof RuleMethodSchema>;
export const RULE_METHODS: readonly RuleMethod[] = RuleMethodSchema.options;

/** Methods as written in an `allow` statement (`read` = get + list, `write` = create + update + delete). */
export const AllowMethodSchema = z.enum(["read", "write", "get", "list", "create", "update", "delete", "invoke"]);
export type AllowMethod = z.infer<typeof AllowMethodSchema>;

export const METHOD_EXPANSION: Readonly<Record<AllowMethod, readonly RuleMethod[]>> = {
  read: ["get", "list"],
  write: ["create", "update", "delete"],
  get: ["get"],
  list: ["list"],
  create: ["create"],
  update: ["update"],
  delete: ["delete"],
  invoke: ["invoke"],
};

/** Type names accepted on the right-hand side of `is`. */
export const RULES_TYPE_NAMES = [
  "bool",
  "bytes",
  "constraint",
  "duration",
  "float",
  "int",
  "latlng",
  "list",
  "map",
  "map_diff",
  "number",
  "path",
  "set",
  "string",
  "timestamp",
] as const;
export type RulesTypeName = (typeof RULES_TYPE_NAMES)[number];

export const RULES_BINARY_OPS = [
  "||",
  "&&",
  "==",
  "!=",
  "<",
  "<=",
  ">",
  ">=",
  "in",
  "+",
  "-",
  "*",
  "/",
  "%",
] as const;
export type RulesBinaryOp = (typeof RULES_BINARY_OPS)[number];

type Pos = { pos?: RulesSourcePos };

export type RulesPathLiteralPart = { kind: "text"; value: string } | { kind: "expr"; expr: RulesExpr };

export type RulesExpr =
  | ({ kind: "null" } & Pos)
  | ({ kind: "bool"; value: boolean } & Pos)
  | ({ kind: "int"; value: number } & Pos)
  | ({ kind: "float"; value: number } & Pos)
  | ({ kind: "string"; value: string } & Pos)
  | ({ kind: "list"; items: RulesExpr[] } & Pos)
  | ({ kind: "map"; entries: Array<{ key: RulesExpr; value: RulesExpr }> } & Pos)
  /** Path literal: each segment is a sequence of text and `$(expr)` parts. */
  | ({ kind: "path"; segments: RulesPathLiteralPart[][] } & Pos)
  | ({ kind: "ident"; name: string } & Pos)
  | ({ kind: "member"; object: RulesExpr; name: string } & Pos)
  | ({ kind: "index"; object: RulesExpr; index: RulesExpr } & Pos)
  | ({ kind: "slice"; object: RulesExpr; start: RulesExpr | null; end: RulesExpr | null } & Pos)
  | ({ kind: "call"; callee: RulesExpr; args: RulesExpr[] } & Pos)
  | ({ kind: "unary"; op: "!" | "-"; operand: RulesExpr } & Pos)
  | ({ kind: "binary"; op: RulesBinaryOp; left: RulesExpr; right: RulesExpr } & Pos)
  | ({ kind: "is"; operand: RulesExpr; typeName: RulesTypeName } & Pos)
  | ({ kind: "ternary"; test: RulesExpr; consequent: RulesExpr; alternate: RulesExpr } & Pos);

/** One `/segment` of a match path: literal, `{name}`, or `{name=**}` (must be last). */
export type RulesPathPatternSegment =
  | { kind: "literal"; value: string }
  | { kind: "wildcard"; name: string }
  | { kind: "recursive"; name: string };

export interface RulesFunctionDecl {
  name: string;
  params: string[];
  lets: Array<{
    name: string;
    value: RulesExpr;
    pos?: RulesSourcePos;
    comments?: string[];
    inlineComment?: string;
  }>;
  body: RulesExpr;
  pos?: RulesSourcePos;
  comments?: string[];
  returnComments?: string[];
  returnInlineComment?: string;
  trailingComments?: string[];
}

export interface RulesAllowStatement {
  methods: AllowMethod[];
  /** `null` = unconditional (`allow read;`). */
  condition: RulesExpr | null;
  pos?: RulesSourcePos;
  comments?: string[];
  inlineComment?: string;
}

export interface RulesMatchBlock {
  segments: RulesPathPatternSegment[];
  functions: RulesFunctionDecl[];
  allows: RulesAllowStatement[];
  matches: RulesMatchBlock[];
  pos?: RulesSourcePos;
  comments?: string[];
  trailingComments?: string[];
}

export interface RulesetAst {
  functions: RulesFunctionDecl[];
  matches: RulesMatchBlock[];
  trailingComments?: string[];
}

/** Render a match path pattern, e.g. `/users/{userId}/{rest=**}`. */
export function formatMatchPath(segments: readonly RulesPathPatternSegment[]): string {
  return segments
    .map((s) => (s.kind === "literal" ? `/${s.value}` : s.kind === "wildcard" ? `/{${s.name}}` : `/{${s.name}=**}`))
    .join("");
}
