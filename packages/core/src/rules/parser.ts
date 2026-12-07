import {
  RULES_TYPE_NAMES,
  type RulesTypeName,
  AllowMethodSchema,
  type AllowMethod,
  type RulesAllowStatement,
  type RulesBinaryOp,
  type RulesExpr,
  type RulesFunctionDecl,
  type RulesMatchBlock,
  type RulesPathLiteralPart,
  type RulesPathPatternSegment,
  type RulesetAst,
  type RulesSourcePos,
} from "@flamingo/protocol";

/** A syntax error at an exact position in the rules source. */
export class RulesSyntaxError extends Error {
  readonly line: number;
  readonly column: number;
  constructor(message: string, pos: RulesSourcePos) {
    super(`${message} (line ${pos.line}, column ${pos.column})`);
    this.name = "RulesSyntaxError";
    this.line = pos.line;
    this.column = pos.column;
  }
}

type TokenKind = "ident" | "int" | "float" | "string" | "punct" | "eof";

interface Token {
  kind: TokenKind;
  /** Identifier name, punctuation text, or decoded string value. */
  text: string;
  /** Numeric value for `int`/`float`. */
  num?: number;
  pos: RulesSourcePos;
}

const PUNCTUATION = [
  "==",
  "!=",
  "<=",
  ">=",
  "&&",
  "||",
  "{",
  "}",
  "(",
  ")",
  "[",
  "]",
  ",",
  ";",
  ":",
  ".",
  "?",
  "!",
  "=",
  "<",
  ">",
  "+",
  "-",
  "*",
  "/",
  "%",
];

const ALLOW_METHODS: ReadonlySet<string> = new Set<AllowMethod>(AllowMethodSchema.options);

/** Characters allowed in a literal path segment (`/users/abc-123`). */
const PATH_CHAR_RE = /[A-Za-z0-9_\-.~%@+]/;

const IDENT_START_RE = /[A-Za-z_]/;
const IDENT_PART_RE = /[A-Za-z0-9_]/;

/**
 * Character scanner with lazily produced tokens so the parser can switch into raw
 * path scanning right after a `/` (paths such as `/users/$(uid)` are not tokenizable
 * with ordinary expression tokens).
 */
class Scanner {
  private offset = 0;
  private line = 1;
  private column = 1;
  private lastTokenLine = 1;
  private peeked: Token | null = null;
  private pendingComments: Array<{ text: string; line: number; endLine: number }> = [];
  private readonly src: string;

  constructor(src: string) {
    this.src = src;
  }

  pos(): RulesSourcePos {
    return { line: this.line, column: this.column };
  }

  private char(ahead = 0): string {
    return this.src[this.offset + ahead] ?? "";
  }

  private advance(count = 1): void {
    for (let i = 0; i < count; i++) {
      const ch = this.src[this.offset];
      this.offset++;
      if (ch === "\n") {
        this.line++;
        this.column = 1;
      } else {
        this.column++;
      }
    }
  }

  private skipTrivia(): void {
    for (;;) {
      const ch = this.char();
      if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
        this.advance();
      } else if (ch === "/" && this.char(1) === "/") {
        const startOffset = this.offset;
        const startLine = this.line;
        while (this.char() !== "" && this.char() !== "\n") this.advance();
        const text = this.src.slice(startOffset, this.offset).replace(/\r$/, "").trimEnd();
        this.pendingComments.push({ text, line: startLine, endLine: startLine });
      } else if (ch === "/" && this.char(1) === "*") {
        const start = this.pos();
        const startOffset = this.offset;
        this.advance(2);
        while (!(this.char() === "*" && this.char(1) === "/")) {
          if (this.char() === "") throw new RulesSyntaxError("Unterminated block comment", start);
          this.advance();
        }
        this.advance(2);
        const text = this.src.slice(startOffset, this.offset);
        this.pendingComments.push({ text, line: start.line, endLine: this.line });
      } else {
        return;
      }
    }
  }

  peek(): Token {
    if (!this.peeked) this.peeked = this.lex();
    return this.peeked;
  }

  next(): Token {
    const tok = this.peek();
    this.peeked = null;
    this.lastTokenLine = tok.pos.line;
    return tok;
  }

  /** Line number of the most recently consumed token. */
  lastLine(): number {
    return this.lastTokenLine;
  }

  /** Drain comments accumulated before the upcoming token. */
  takeLeadingComments(): string[] | undefined {
    this.peek();
    if (this.pendingComments.length === 0) return undefined;
    const out = this.pendingComments.map((c) => c.text);
    this.pendingComments = [];
    return out;
  }

  /** Drain comments accumulated strictly before `line` (e.g. comments inside a multi-line expression). */
  takeCommentsBeforeLine(line: number): string[] | undefined {
    const out: string[] = [];
    while (this.pendingComments.length > 0 && this.pendingComments[0]!.endLine < line) {
      out.push(this.pendingComments.shift()!.text);
    }
    return out.length > 0 ? out : undefined;
  }

  /** If the next comment lies on `line`, remove and return it as an inline trailing comment. */
  takeInlineComment(line: number): string | undefined {
    this.peek();
    const first = this.pendingComments[0];
    if (first && first.line === line && first.endLine === line) {
      this.pendingComments.shift();
      return first.text;
    }
    return undefined;
  }

  /** True when raw scanning is safe (no token has been looked ahead). */
  private assertNoLookahead(): void {
    if (this.peeked) {
      throw new Error("Scanner invariant violated: raw path scan with a pending lookahead token.");
    }
  }

  private lex(): Token {
    this.skipTrivia();
    const pos = this.pos();
    const ch = this.char();
    if (ch === "") return { kind: "eof", text: "", pos };

    if (IDENT_START_RE.test(ch)) {
      let text = "";
      while (IDENT_PART_RE.test(this.char())) {
        text += this.char();
        this.advance();
      }
      return { kind: "ident", text, pos };
    }

    if (/[0-9]/.test(ch)) return this.lexNumber(pos);

    if (ch === "'" || ch === '"') return this.lexString(pos);

    for (const p of PUNCTUATION) {
      if (this.src.startsWith(p, this.offset)) {
        this.advance(p.length);
        return { kind: "punct", text: p, pos };
      }
    }
    throw new RulesSyntaxError(`Unexpected character '${ch}'`, pos);
  }

  private lexNumber(pos: RulesSourcePos): Token {
    let text = "";
    let isFloat = false;
    while (/[0-9]/.test(this.char())) {
      text += this.char();
      this.advance();
    }
    if (this.char() === "." && /[0-9]/.test(this.char(1))) {
      isFloat = true;
      text += ".";
      this.advance();
      while (/[0-9]/.test(this.char())) {
        text += this.char();
        this.advance();
      }
    }
    if ((this.char() === "e" || this.char() === "E") && /[0-9+-]/.test(this.char(1))) {
      isFloat = true;
      text += "e";
      this.advance();
      if (this.char() === "+" || this.char() === "-") {
        text += this.char();
        this.advance();
      }
      if (!/[0-9]/.test(this.char())) throw new RulesSyntaxError("Malformed number exponent", pos);
      while (/[0-9]/.test(this.char())) {
        text += this.char();
        this.advance();
      }
    }
    const num = Number(text);
    if (!isFloat && !Number.isSafeInteger(num)) {
      throw new RulesSyntaxError(`Integer literal '${text}' is out of range`, pos);
    }
    return { kind: isFloat ? "float" : "int", text, num, pos };
  }

  private lexString(pos: RulesSourcePos): Token {
    const quote = this.char();
    this.advance();
    let value = "";
    for (;;) {
      const ch = this.char();
      if (ch === "" || ch === "\n") throw new RulesSyntaxError("Unterminated string literal", pos);
      if (ch === quote) {
        this.advance();
        return { kind: "string", text: value, pos };
      }
      if (ch === "\\") {
        const esc = this.char(1);
        const simple: Record<string, string> = {
          n: "\n",
          t: "\t",
          r: "\r",
          "\\": "\\",
          "'": "'",
          '"': '"',
          "/": "/",
        };
        if (esc === "u") {
          const hex = this.src.slice(this.offset + 2, this.offset + 6);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw new RulesSyntaxError("Invalid \\u escape", this.pos());
          value += String.fromCharCode(Number.parseInt(hex, 16));
          this.advance(6);
          continue;
        }
        const mapped = simple[esc];
        if (mapped === undefined) {
          // Unknown escapes are preserved verbatim (regex patterns such as '\\d' or '\d').
          value += `\\${esc}`;
        } else {
          value += mapped;
        }
        this.advance(2);
        continue;
      }
      value += ch;
      this.advance();
    }
  }

  /**
   * Scan raw literal path characters immediately at the cursor (no whitespace skipping).
   * Returns the empty string when the next character cannot start a path segment.
   */
  scanPathChars(): string {
    this.assertNoLookahead();
    let text = "";
    for (;;) {
      const ch = this.char();
      // A ':' belongs to the segment only as a namespace separator (`crm:contacts`), so
      // `cond ? /a/b: /c/d`-style text never swallows a following ':'.
      const isNamespaceColon = ch === ":" && text !== "" && /[A-Za-z]/.test(this.char(1));
      if (ch === "" || !(PATH_CHAR_RE.test(ch) || isNamespaceColon)) return text;
      text += ch;
      this.advance();
    }
  }

  /** Consume `literal` if the raw source continues with it (no whitespace skipping). */
  consumeRaw(literal: string): boolean {
    this.assertNoLookahead();
    if (this.src.startsWith(literal, this.offset)) {
      this.advance(literal.length);
      return true;
    }
    return false;
  }

  rawChar(): string {
    this.assertNoLookahead();
    return this.char();
  }
}

/** Recursive-descent parser for the Flamingo Security Rules language. */
class Parser {
  private readonly scanner: Scanner;

  constructor(src: string) {
    this.scanner = new Scanner(src);
  }

  private fail(message: string, pos: RulesSourcePos = this.scanner.peek().pos): never {
    throw new RulesSyntaxError(message, pos);
  }

  private describe(tok: Token): string {
    if (tok.kind === "eof") return "end of file";
    if (tok.kind === "string") return `string '${tok.text}'`;
    return `'${tok.text}'`;
  }

  private isPunct(text: string): boolean {
    const tok = this.scanner.peek();
    return tok.kind === "punct" && tok.text === text;
  }

  private isKeyword(text: string): boolean {
    const tok = this.scanner.peek();
    return tok.kind === "ident" && tok.text === text;
  }

  private acceptPunct(text: string): boolean {
    if (this.isPunct(text)) {
      this.scanner.next();
      return true;
    }
    return false;
  }

  private expectPunct(text: string): Token {
    const tok = this.scanner.peek();
    if (tok.kind !== "punct" || tok.text !== text) {
      this.fail(`Expected '${text}' but found ${this.describe(tok)}`, tok.pos);
    }
    return this.scanner.next();
  }

  private expectKeyword(text: string): Token {
    const tok = this.scanner.peek();
    if (tok.kind !== "ident" || tok.text !== text) {
      this.fail(`Expected '${text}' but found ${this.describe(tok)}`, tok.pos);
    }
    return this.scanner.next();
  }

  private expectIdent(what: string): Token {
    const tok = this.scanner.peek();
    if (tok.kind !== "ident") this.fail(`Expected ${what} but found ${this.describe(tok)}`, tok.pos);
    return this.scanner.next();
  }

  /* ----------------------------- Declarations ----------------------------- */

  parseRuleset(): RulesetAst {
    const functions: RulesFunctionDecl[] = [];
    const matches: RulesMatchBlock[] = [];
    while (this.scanner.peek().kind !== "eof") {
      if (this.isKeyword("function")) functions.push(this.parseFunction());
      else if (this.isKeyword("match")) matches.push(this.parseMatch());
      else this.fail(`Expected 'match' or 'function' but found ${this.describe(this.scanner.peek())}`);
    }
    const trailingComments = this.scanner.takeLeadingComments();
    return { functions, matches, ...(trailingComments ? { trailingComments } : {}) };
  }

  private parseMatch(): RulesMatchBlock {
    const comments = this.scanner.takeLeadingComments();
    const pos = this.expectKeyword("match").pos;
    const segments = this.parseMatchPath();
    this.expectPunct("{");
    const block: RulesMatchBlock = {
      pos,
      segments,
      functions: [],
      allows: [],
      matches: [],
      ...(comments ? { comments } : {}),
    };
    while (!this.isPunct("}")) {
      if (this.isKeyword("allow")) block.allows.push(this.parseAllow());
      else if (this.isKeyword("match")) block.matches.push(this.parseMatch());
      else if (this.isKeyword("function")) block.functions.push(this.parseFunction());
      else {
        this.fail(
          `Expected 'allow', 'match', or 'function' but found ${this.describe(this.scanner.peek())}`,
        );
      }
    }
    const trailingComments = this.scanner.takeLeadingComments();
    if (trailingComments) block.trailingComments = trailingComments;
    this.expectPunct("}");
    return block;
  }

  private parseMatchPath(): RulesPathPatternSegment[] {
    const start = this.expectPunct("/").pos;
    const segments: RulesPathPatternSegment[] = [];
    for (;;) {
      const segPos = this.scanner.pos();
      if (this.scanner.consumeRaw("{")) {
        const name = this.scanner.scanPathChars();
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
          this.fail(`Invalid wildcard name '{${name}'`, segPos);
        }
        if (this.scanner.consumeRaw("=**}")) {
          segments.push({ kind: "recursive", name });
        } else if (this.scanner.consumeRaw("}")) {
          segments.push({ kind: "wildcard", name });
        } else {
          this.fail(`Expected '}' or '=**}' to close wildcard '{${name}'`, this.scanner.pos());
        }
      } else {
        const value = this.scanner.scanPathChars();
        if (!value) this.fail("Expected a path segment after '/'", segPos);
        segments.push({ kind: "literal", value });
      }
      if (!this.scanner.consumeRaw("/")) break;
    }
    if (segments.filter((s) => s.kind === "recursive").length > 1) {
      this.fail("A match path can contain at most one recursive wildcard '{name=**}'", start);
    }
    return segments;
  }

  private parseAllow(): RulesAllowStatement {
    const leading = this.scanner.takeLeadingComments();
    const pos = this.expectKeyword("allow").pos;
    const methods: AllowMethod[] = [];
    do {
      const tok = this.expectIdent(`an allow method (${[...ALLOW_METHODS].join(", ")})`);
      if (!ALLOW_METHODS.has(tok.text)) {
        this.fail(`Unknown allow method '${tok.text}'. Use one of: ${[...ALLOW_METHODS].join(", ")}`, tok.pos);
      }
      methods.push(tok.text as AllowMethod);
    } while (this.acceptPunct(","));

    let condition: RulesExpr | null = null;
    if (this.acceptPunct(":")) {
      this.expectKeyword("if");
      condition = this.parseExpr();
    }
    this.acceptPunct(";");
    const endLine = this.scanner.lastLine();
    // Preserve any comments that appeared inside a multi-line expression alongside leading comments.
    const inner = this.scanner.takeCommentsBeforeLine(endLine);
    const inlineComment = this.scanner.takeInlineComment(endLine);
    const allComments =
      leading && inner ? [...leading, ...inner] : (leading ?? inner);
    return {
      pos,
      methods,
      condition,
      ...(allComments ? { comments: allComments } : {}),
      ...(inlineComment ? { inlineComment } : {}),
    };
  }

  private parseFunction(): RulesFunctionDecl {
    const comments = this.scanner.takeLeadingComments();
    const pos = this.expectKeyword("function").pos;
    const name = this.expectIdent("function name").text;
    this.expectPunct("(");
    const params: string[] = [];
    if (!this.isPunct(")")) {
      do {
        params.push(this.expectIdent("parameter name").text);
      } while (this.acceptPunct(","));
    }
    this.expectPunct(")");
    this.expectPunct("{");
    const lets: RulesFunctionDecl["lets"] = [];
    while (this.isKeyword("let")) {
      const letComments = this.scanner.takeLeadingComments();
      const letPos = this.scanner.next().pos;
      const letName = this.expectIdent("variable name").text;
      this.expectPunct("=");
      const value = this.parseExpr();
      this.expectPunct(";");
      const letInline = this.scanner.takeInlineComment(this.scanner.lastLine());
      lets.push({
        name: letName,
        value,
        pos: letPos,
        ...(letComments ? { comments: letComments } : {}),
        ...(letInline ? { inlineComment: letInline } : {}),
      });
    }
    const returnComments = this.scanner.takeLeadingComments();
    this.expectKeyword("return");
    const body = this.parseExpr();
    this.acceptPunct(";");
    const returnInlineComment = this.scanner.takeInlineComment(this.scanner.lastLine());
    const trailingComments = this.scanner.takeLeadingComments();
    this.expectPunct("}");
    return {
      pos,
      name,
      params,
      lets,
      body,
      ...(comments ? { comments } : {}),
      ...(returnComments ? { returnComments } : {}),
      ...(returnInlineComment ? { returnInlineComment } : {}),
      ...(trailingComments ? { trailingComments } : {}),
    };
  }

  /* ----------------------------- Expressions ----------------------------- */

  parseStandaloneExpr(): RulesExpr {
    const expr = this.parseExpr();
    const tail = this.scanner.peek();
    if (tail.kind !== "eof") this.fail(`Unexpected ${this.describe(tail)} after expression`, tail.pos);
    return expr;
  }

  parseExpr(): RulesExpr {
    const test = this.parseOr();
    if (this.isPunct("?")) {
      const pos = this.scanner.next().pos;
      const consequent = this.parseExpr();
      this.expectPunct(":");
      const alternate = this.parseExpr();
      return { kind: "ternary", pos, test, consequent, alternate };
    }
    return test;
  }

  private parseBinaryLevel(ops: readonly RulesBinaryOp[], next: () => RulesExpr): RulesExpr {
    let left = next();
    for (;;) {
      const tok = this.scanner.peek();
      const op = ops.find((o) => tok.kind === "punct" && tok.text === o);
      if (!op) return left;
      this.scanner.next();
      const right = next();
      left = { kind: "binary", pos: tok.pos, op, left, right };
    }
  }

  private parseOr(): RulesExpr {
    return this.parseBinaryLevel(["||"], () => this.parseAnd());
  }

  private parseAnd(): RulesExpr {
    return this.parseBinaryLevel(["&&"], () => this.parseRelation());
  }

  private parseRelation(): RulesExpr {
    let left = this.parseAdditive();
    for (;;) {
      const tok = this.scanner.peek();
      if (tok.kind === "punct" && ["==", "!=", "<", "<=", ">", ">="].includes(tok.text)) {
        this.scanner.next();
        const right = this.parseAdditive();
        left = { kind: "binary", pos: tok.pos, op: tok.text as RulesBinaryOp, left, right };
      } else if (tok.kind === "ident" && tok.text === "in") {
        this.scanner.next();
        const right = this.parseAdditive();
        left = { kind: "binary", pos: tok.pos, op: "in", left, right };
      } else if (tok.kind === "ident" && tok.text === "is") {
        this.scanner.next();
        const typeTok = this.expectIdent("a type name");
        if (!(RULES_TYPE_NAMES as readonly string[]).includes(typeTok.text)) {
          this.fail(`Unknown type '${typeTok.text}' in 'is' expression`, typeTok.pos);
        }
        left = { kind: "is", pos: tok.pos, operand: left, typeName: typeTok.text as RulesTypeName };
      } else {
        return left;
      }
    }
  }

  private parseAdditive(): RulesExpr {
    return this.parseBinaryLevel(["+", "-"], () => this.parseMultiplicative());
  }

  private parseMultiplicative(): RulesExpr {
    return this.parseBinaryLevel(["*", "/", "%"], () => this.parseUnary());
  }

  private parseUnary(): RulesExpr {
    const tok = this.scanner.peek();
    if (tok.kind === "punct" && (tok.text === "!" || tok.text === "-")) {
      this.scanner.next();
      const operand = this.parseUnary();
      return { kind: "unary", pos: tok.pos, op: tok.text, operand };
    }
    return this.parsePostfix();
  }

  private parsePostfix(): RulesExpr {
    let expr = this.parsePrimary();
    for (;;) {
      const tok = this.scanner.peek();
      if (tok.kind !== "punct") return expr;
      if (tok.text === ".") {
        this.scanner.next();
        const name = this.expectIdent("a field or method name").text;
        expr = { kind: "member", pos: tok.pos, object: expr, name };
      } else if (tok.text === "(") {
        this.scanner.next();
        const args: RulesExpr[] = [];
        if (!this.isPunct(")")) {
          do {
            args.push(this.parseExpr());
          } while (this.acceptPunct(","));
        }
        this.expectPunct(")");
        expr = { kind: "call", pos: tok.pos, callee: expr, args };
      } else if (tok.text === "[") {
        this.scanner.next();
        let start: RulesExpr | null = null;
        if (!this.isPunct(":")) start = this.parseExpr();
        if (this.acceptPunct(":")) {
          const end = this.isPunct("]") ? null : this.parseExpr();
          this.expectPunct("]");
          expr = { kind: "slice", pos: tok.pos, object: expr, start, end };
        } else {
          this.expectPunct("]");
          expr = { kind: "index", pos: tok.pos, object: expr, index: start! };
        }
      } else {
        return expr;
      }
    }
  }

  private parsePrimary(): RulesExpr {
    const tok = this.scanner.peek();
    const pos = tok.pos;
    switch (tok.kind) {
      case "int":
        this.scanner.next();
        return { kind: "int", pos, value: tok.num! };
      case "float":
        this.scanner.next();
        return { kind: "float", pos, value: tok.num! };
      case "string":
        this.scanner.next();
        return { kind: "string", pos, value: tok.text };
      case "ident": {
        this.scanner.next();
        if (tok.text === "true") return { kind: "bool", pos, value: true };
        if (tok.text === "false") return { kind: "bool", pos, value: false };
        if (tok.text === "null") return { kind: "null", pos };
        return { kind: "ident", pos, name: tok.text };
      }
      case "punct":
        break;
      case "eof":
        this.fail("Unexpected end of file in expression", pos);
    }

    if (tok.text === "(") {
      this.scanner.next();
      const inner = this.parseExpr();
      this.expectPunct(")");
      return inner;
    }
    if (tok.text === "[") {
      this.scanner.next();
      const items: RulesExpr[] = [];
      if (!this.isPunct("]")) {
        do {
          if (this.isPunct("]")) break;
          items.push(this.parseExpr());
        } while (this.acceptPunct(","));
      }
      this.expectPunct("]");
      return { kind: "list", pos, items };
    }
    if (tok.text === "{") {
      this.scanner.next();
      const entries: Array<{ key: RulesExpr; value: RulesExpr }> = [];
      if (!this.isPunct("}")) {
        do {
          if (this.isPunct("}")) break;
          const key = this.parseExpr();
          this.expectPunct(":");
          const value = this.parseExpr();
          entries.push({ key, value });
        } while (this.acceptPunct(","));
      }
      this.expectPunct("}");
      return { kind: "map", pos, entries };
    }
    if (tok.text === "/") {
      return this.parsePathLiteral();
    }
    this.fail(`Unexpected ${this.describe(tok)} in expression`, pos);
  }

  /** `/users/$(request.auth.uid)/notes/$(noteId)` */
  private parsePathLiteral(): RulesExpr {
    const pos = this.expectPunct("/").pos;
    const segments: RulesPathLiteralPart[][] = [];
    for (;;) {
      const parts: RulesPathLiteralPart[] = [];
      for (;;) {
        if (this.scanner.consumeRaw("$(")) {
          const expr = this.parseExpr();
          this.expectPunct(")");
          parts.push({ kind: "expr", expr });
          continue;
        }
        const text = this.scanner.scanPathChars();
        if (!text) break;
        parts.push({ kind: "text", value: text });
      }
      if (parts.length === 0) this.fail("Expected a path segment after '/'", this.scanner.pos());
      segments.push(parts);
      if (!this.scanner.consumeRaw("/")) break;
    }
    return { kind: "path", pos, segments };
  }
}

/** Parse Security Rules source into an AST, throwing `RulesSyntaxError` on failure. */
export function parseRules(source: string): RulesetAst {
  return new Parser(source).parseRuleset();
}

/** Parse a standalone rules expression (used by tests and simulators). */
export function parseRulesExpression(source: string): RulesExpr {
  return new Parser(source).parseStandaloneExpr();
}
