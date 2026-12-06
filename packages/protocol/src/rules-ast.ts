import { z } from "zod";

/**
 * JSON AST of the Flamingo Security Rules language.
 *
 * The text DSL is canonical; this is its lossless structured form. The parser emits it,
 * a printer turns it back into source, and `rules_apply` accepts either representation.
 * `pos` is filled in by the parser and optional when authoring JSON by hand.
 */

export const RulesSourcePosSchema = z.object({
  line: z.number().int().positive(),
  column: z.number().int().positive(),
});
export type RulesSourcePos = z.infer<typeof RulesSourcePosSchema>;

/** Rules request methods. `invoke` is calling an installed outside API (`flamingo:apis`) from a page. */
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

const IDENT = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "Must be an identifier");
const PATH_TEXT = z
  .string()
  .regex(/^[A-Za-z0-9_\-.~%@+]+(?::[A-Za-z][A-Za-z0-9_\-.~%@+]*)?$/, "Invalid path segment characters");
const pos = RulesSourcePosSchema.optional();

export const RulesExprSchema: z.ZodType<RulesExpr, RulesExpr> = z.lazy(() =>
  z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("null"), pos }),
    z.object({ kind: z.literal("bool"), value: z.boolean(), pos }),
    z.object({ kind: z.literal("int"), value: z.number().int().refine(Number.isSafeInteger), pos }),
    z.object({ kind: z.literal("float"), value: z.number(), pos }),
    z.object({ kind: z.literal("string"), value: z.string(), pos }),
    z.object({ kind: z.literal("list"), items: z.array(RulesExprSchema), pos }),
    z.object({
      kind: z.literal("map"),
      entries: z.array(z.object({ key: RulesExprSchema, value: RulesExprSchema })),
      pos,
    }),
    z.object({
      kind: z.literal("path"),
      segments: z
        .array(
          z
            .array(
              z.union([
                z.object({ kind: z.literal("text"), value: PATH_TEXT }),
                z.object({ kind: z.literal("expr"), expr: RulesExprSchema }),
              ]),
            )
            .min(1),
        )
        .min(1),
      pos,
    }),
    z.object({ kind: z.literal("ident"), name: IDENT, pos }),
    z.object({ kind: z.literal("member"), object: RulesExprSchema, name: IDENT, pos }),
    z.object({ kind: z.literal("index"), object: RulesExprSchema, index: RulesExprSchema, pos }),
    z.object({
      kind: z.literal("slice"),
      object: RulesExprSchema,
      start: RulesExprSchema.nullable(),
      end: RulesExprSchema.nullable(),
      pos,
    }),
    z.object({ kind: z.literal("call"), callee: RulesExprSchema, args: z.array(RulesExprSchema), pos }),
    z.object({ kind: z.literal("unary"), op: z.enum(["!", "-"]), operand: RulesExprSchema, pos }),
    z.object({
      kind: z.literal("binary"),
      op: z.enum(RULES_BINARY_OPS),
      left: RulesExprSchema,
      right: RulesExprSchema,
      pos,
    }),
    z.object({ kind: z.literal("is"), operand: RulesExprSchema, typeName: z.enum(RULES_TYPE_NAMES), pos }),
    z.object({
      kind: z.literal("ternary"),
      test: RulesExprSchema,
      consequent: RulesExprSchema,
      alternate: RulesExprSchema,
      pos,
    }),
  ]),
);

/** One `/segment` of a match path: literal, `{name}`, or `{name=**}` (must be last). */
export const RulesPathPatternSegmentSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("literal"), value: PATH_TEXT }),
  z.object({ kind: z.literal("wildcard"), name: IDENT }),
  z.object({ kind: z.literal("recursive"), name: IDENT }),
]);
export type RulesPathPatternSegment = z.infer<typeof RulesPathPatternSegmentSchema>;

const comments = z.array(z.string()).optional();
const inlineComment = z.string().optional();
const trailingComments = z.array(z.string()).optional();

export const RulesFunctionDeclSchema = z.object({
  name: IDENT,
  params: z.array(IDENT),
  lets: z.array(z.object({ name: IDENT, value: RulesExprSchema, pos, comments, inlineComment })),
  body: RulesExprSchema,
  pos,
  comments,
  returnComments: comments,
  returnInlineComment: inlineComment,
  trailingComments,
});
export type RulesFunctionDecl = z.infer<typeof RulesFunctionDeclSchema>;

export const RulesAllowStatementSchema = z.object({
  methods: z.array(AllowMethodSchema).min(1),
  /** `null` = unconditional (`allow read;`). */
  condition: RulesExprSchema.nullable(),
  pos,
  comments,
  inlineComment,
});
export type RulesAllowStatement = z.infer<typeof RulesAllowStatementSchema>;

export interface RulesMatchBlock {
  segments: RulesPathPatternSegment[];
  functions: RulesFunctionDecl[];
  allows: RulesAllowStatement[];
  matches: RulesMatchBlock[];
  pos?: RulesSourcePos;
  comments?: string[];
  trailingComments?: string[];
}

/** JSON input form: nested arrays may be omitted. */
export interface RulesMatchBlockInput {
  segments: RulesPathPatternSegment[];
  functions?: z.input<typeof RulesFunctionDeclSchema>[];
  allows?: z.input<typeof RulesAllowStatementSchema>[];
  matches?: RulesMatchBlockInput[];
  pos?: RulesSourcePos;
  comments?: string[];
  trailingComments?: string[];
}

export const RulesMatchBlockSchema: z.ZodType<RulesMatchBlock, RulesMatchBlockInput> = z.lazy(() =>
  z.object({
    segments: z.array(RulesPathPatternSegmentSchema).min(1),
    functions: z.array(RulesFunctionDeclSchema).default([]),
    allows: z.array(RulesAllowStatementSchema).default([]),
    matches: z.array(RulesMatchBlockSchema).default([]),
    pos,
    comments,
    trailingComments,
  }),
) as z.ZodType<RulesMatchBlock, RulesMatchBlockInput>;

export const RulesetAstSchema = z.object({
  functions: z.array(RulesFunctionDeclSchema).default([]),
  matches: z.array(RulesMatchBlockSchema).default([]),
  trailingComments,
});
export type RulesetAst = z.infer<typeof RulesetAstSchema>;

/** Render a match path pattern, e.g. `/users/{userId}/{rest=**}`. */
export function formatMatchPath(segments: readonly RulesPathPatternSegment[]): string {
  return segments
    .map((s) => (s.kind === "literal" ? `/${s.value}` : s.kind === "wildcard" ? `/{${s.name}}` : `/{${s.name}=**}`))
    .join("");
}
