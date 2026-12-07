import { AllowMethodSchema, RULES_TYPE_NAMES } from "@flamingo/protocol";
import { DOCUMENT_FUNCTIONS, GLOBAL_FUNCTIONS, NAMESPACES } from "./stdlib.ts";

/** Semantic token kinds produced for Security Rules syntax highlighting. */
export type RulesHighlightKind =
  | "plain"
  | "comment"
  | "keyword"
  | "method"
  | "type"
  | "builtin"
  | "function"
  | "property"
  | "string"
  | "number"
  | "boolean"
  | "path"
  | "wildcard"
  | "operator"
  | "punctuation";

export interface RulesHighlightToken {
  kind: RulesHighlightKind;
  text: string;
}

const KEYWORDS = new Set(["match", "allow", "function", "let", "return", "if", "in", "is"]);
const BOOLEANS = new Set(["true", "false", "null"]);
const ROOT_GLOBALS = new Set(["request", "resource"]);
const ALLOW_METHODS: ReadonlySet<string> = new Set<string>(AllowMethodSchema.options);
const TYPE_NAMES: ReadonlySet<string> = new Set<string>(RULES_TYPE_NAMES);
const CALLABLE_BUILTINS: ReadonlySet<string> = new Set<string>([
  ...GLOBAL_FUNCTIONS,
  ...DOCUMENT_FUNCTIONS,
]);

const OPERATORS = [
  "==",
  "!=",
  "<=",
  ">=",
  "&&",
  "||",
  "!",
  "=",
  "<",
  ">",
  "+",
  "-",
  "*",
  "/",
  "%",
  "?",
  ":",
];

const PUNCTUATION = new Set(["{", "}", "(", ")", "[", "]", ",", ";", "."]);

const IDENT_START_RE = /[A-Za-z_]/;
const IDENT_PART_RE = /[A-Za-z0-9_]/;
const DIGIT_RE = /[0-9]/;
const PATH_CHAR_RE = /[A-Za-z0-9_\-.~%@+]/;

/**
 * Fault-tolerant, lossless tokenizer for the Flamingo Security Rules language.
 *
 * Guarantees that concatenating `token.text` across all returned tokens always
 * reproduces `source` verbatim, even for incomplete or syntactically invalid input.
 */
export function tokenizeRules(source: string): RulesHighlightToken[] {
  const tokens: RulesHighlightToken[] = [];
  const len = source.length;
  let i = 0;

  function push(kind: RulesHighlightKind, text: string): void {
    if (!text) return;
    const prev = tokens[tokens.length - 1];
    if (prev && prev.kind === kind) {
      prev.text += text;
    } else {
      tokens.push({ kind, text });
    }
  }

  function peekNextNonSpaceChar(from: number): string {
    let j = from;
    while (j < len && (source[j] === " " || source[j] === "\t")) j++;
    return source[j] ?? "";
  }

  function scanPathChars(): string {
    const start = i;
    while (i < len) {
      const ch = source[i]!;
      const hasText = i > start;
      const isNamespaceColon = ch === ":" && hasText && /[A-Za-z]/.test(source[i + 1] ?? "");
      if (!(PATH_CHAR_RE.test(ch) || isNamespaceColon)) break;
      i++;
    }
    return source.slice(start, i);
  }

  function scanMatchPath(): void {
    while (i < len && source[i] === "/" && source[i + 1] !== "/" && source[i + 1] !== "*") {
      push("path", "/");
      i++;
      if (i < len && source[i] === "{") {
        push("punctuation", "{");
        i++;
        const nameStart = i;
        while (i < len && IDENT_PART_RE.test(source[i]!)) i++;
        if (i > nameStart) push("wildcard", source.slice(nameStart, i));
        if (source.startsWith("=**}", i)) {
          push("operator", "=**");
          push("punctuation", "}");
          i += 4;
        } else if (source[i] === "}") {
          push("punctuation", "}");
          i++;
        } else {
          // Incomplete wildcard while typing: stop path scanning cleanly.
          return;
        }
      } else {
        const seg = scanPathChars();
        if (seg) push("path", seg);
        else return;
      }
    }
  }

  function scanExprPath(): void {
    if (source[i] !== "/") return;
    push("path", "/");
    i++;

    for (;;) {
      let consumedSegmentPart = false;
      for (;;) {
        if (source.startsWith("$(", i)) {
          consumedSegmentPart = true;
          push("operator", "$(");
          i += 2;
          scanRange(true);
          if (i < len && source[i] === ")") {
            push("operator", ")");
            i++;
          } else {
            return;
          }
          continue;
        }
        const seg = scanPathChars();
        if (!seg) break;
        consumedSegmentPart = true;
        push("path", seg);
      }
      if (!consumedSegmentPart) return;
      if (i < len && source[i] === "/" && source[i + 1] !== "/" && source[i + 1] !== "*") {
        push("path", "/");
        i++;
      } else {
        return;
      }
    }
  }

  function scanString(): void {
    const start = i;
    const quote = source[i]!;
    i++;
    while (i < len) {
      const ch = source[i]!;
      if (ch === "\n") break;
      if (ch === "\\") {
        i += i + 1 < len && source[i + 1] !== "\n" ? 2 : 1;
        continue;
      }
      i++;
      if (ch === quote) break;
    }
    push("string", source.slice(start, i));
  }

  function scanNumber(): void {
    const start = i;
    while (i < len && DIGIT_RE.test(source[i]!)) i++;
    if (source[i] === "." && DIGIT_RE.test(source[i + 1] ?? "")) {
      i++;
      while (i < len && DIGIT_RE.test(source[i]!)) i++;
    }
    if (source[i] === "e" || source[i] === "E") {
      const next = source[i + 1] ?? "";
      const afterSign = source[i + 2] ?? "";
      if (DIGIT_RE.test(next) || ((next === "+" || next === "-") && DIGIT_RE.test(afterSign))) {
        i++;
        if (source[i] === "+" || source[i] === "-") i++;
        while (i < len && DIGIT_RE.test(source[i]!)) i++;
      }
    }
    push("number", source.slice(start, i));
  }

  function scanRange(stopAtClosingParen: boolean): void {
    let parenDepth = 0;
    let prevCanEndExpr = false;
    let expectMatchPath = false;
    let inAllowMethods = false;
    let afterFunction = false;
    let afterIs = false;
    let afterDot = false;

    while (i < len) {
      const ch = source[i]!;

      // Whitespace
      if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
        const start = i;
        while (i < len) {
          const w = source[i]!;
          if (w !== " " && w !== "\t" && w !== "\r" && w !== "\n") break;
          i++;
        }
        push("plain", source.slice(start, i));
        continue;
      }

      // Line comment
      if (ch === "/" && source[i + 1] === "/") {
        const start = i;
        i += 2;
        while (i < len && source[i] !== "\n") i++;
        push("comment", source.slice(start, i));
        continue;
      }

      // Block comment
      if (ch === "/" && source[i + 1] === "*") {
        const start = i;
        i += 2;
        while (i < len && !(source[i] === "*" && source[i + 1] === "/")) i++;
        if (i < len) i += 2;
        push("comment", source.slice(start, i));
        continue;
      }

      // Match path right after `match`
      if (expectMatchPath && ch === "/") {
        expectMatchPath = false;
        scanMatchPath();
        prevCanEndExpr = false;
        continue;
      }
      expectMatchPath = false;

      // Closing delimiter for `$( ... )` interpolation
      if (stopAtClosingParen) {
        if (ch === ")" && parenDepth === 0) return;
        // `;` cannot appear inside an expression; recover from unclosed `$(`
        if (ch === ";") return;
      }

      // Expression path literal (when `/` cannot be binary division)
      if (ch === "/" && !prevCanEndExpr) {
        afterDot = false;
        afterFunction = false;
        afterIs = false;
        inAllowMethods = false;
        scanExprPath();
        prevCanEndExpr = true;
        continue;
      }

      // Strings
      if (ch === "'" || ch === '"') {
        scanString();
        prevCanEndExpr = true;
        afterDot = false;
        afterFunction = false;
        afterIs = false;
        inAllowMethods = false;
        continue;
      }

      // Numbers
      if (DIGIT_RE.test(ch)) {
        scanNumber();
        prevCanEndExpr = true;
        afterDot = false;
        afterFunction = false;
        afterIs = false;
        inAllowMethods = false;
        continue;
      }

      // Identifiers, keywords, allow methods, types, builtins, functions, properties
      if (IDENT_START_RE.test(ch)) {
        const start = i;
        while (i < len && IDENT_PART_RE.test(source[i]!)) i++;
        const word = source.slice(start, i);
        const nextChar = peekNextNonSpaceChar(i);

        if (afterDot) {
          push(nextChar === "(" ? "function" : "property", word);
          afterDot = false;
          prevCanEndExpr = true;
          continue;
        }

        if (afterFunction) {
          push("function", word);
          afterFunction = false;
          prevCanEndExpr = false;
          continue;
        }

        if (afterIs) {
          afterIs = false;
          push(TYPE_NAMES.has(word) ? "type" : "plain", word);
          prevCanEndExpr = true;
          continue;
        }

        if (inAllowMethods && ALLOW_METHODS.has(word)) {
          push("method", word);
          prevCanEndExpr = false;
          continue;
        }
        inAllowMethods = false;

        if (KEYWORDS.has(word)) {
          push("keyword", word);
          if (word === "match") expectMatchPath = true;
          else if (word === "allow") inAllowMethods = true;
          else if (word === "function") afterFunction = true;
          else if (word === "is") afterIs = true;
          prevCanEndExpr = false;
          continue;
        }

        if (BOOLEANS.has(word)) {
          push("boolean", word);
          prevCanEndExpr = true;
          continue;
        }

        if (ROOT_GLOBALS.has(word)) {
          push("builtin", word);
          prevCanEndExpr = true;
          continue;
        }

        if (NAMESPACES.has(word) && nextChar === ".") {
          push("builtin", word);
          prevCanEndExpr = true;
          continue;
        }

        if (CALLABLE_BUILTINS.has(word) && nextChar === "(") {
          push("builtin", word);
          prevCanEndExpr = true;
          continue;
        }

        if (nextChar === "(") {
          push("function", word);
          prevCanEndExpr = true;
          continue;
        }

        push("plain", word);
        prevCanEndExpr = true;
        continue;
      }

      // Operators (longest match first)
      let matchedOp: string | null = null;
      for (const op of OPERATORS) {
        if (source.startsWith(op, i)) {
          matchedOp = op;
          break;
        }
      }
      if (matchedOp !== null) {
        push("operator", matchedOp);
        i += matchedOp.length;
        prevCanEndExpr = false;
        afterDot = false;
        afterFunction = false;
        afterIs = false;
        inAllowMethods = false;
        continue;
      }

      // Punctuation
      if (PUNCTUATION.has(ch)) {
        push("punctuation", ch);
        i++;
        if (stopAtClosingParen) {
          if (ch === "(") parenDepth++;
          else if (ch === ")") parenDepth--;
        }
        afterDot = ch === ".";
        afterFunction = false;
        afterIs = false;
        if (ch !== ",") inAllowMethods = false;
        prevCanEndExpr = ch === ")" || ch === "]" || ch === "}";
        continue;
      }

      // Unknown character: preserve verbatim without failing
      push("plain", ch);
      i++;
      prevCanEndExpr = false;
      afterDot = false;
      afterFunction = false;
      afterIs = false;
      inAllowMethods = false;
    }
  }

  scanRange(false);
  return tokens;
}

/**
 * Tokenize Security Rules source grouped by `\n`-delimited lines.
 * Multi-line tokens (such as block comments) are split across their constituent lines.
 */
export function tokenizeRulesByLine(source: string): RulesHighlightToken[][] {
  const lines: RulesHighlightToken[][] = [[]];
  for (const token of tokenizeRules(source)) {
    if (!token.text.includes("\n")) {
      lines[lines.length - 1]!.push(token);
      continue;
    }
    const parts = token.text.split("\n");
    for (let idx = 0; idx < parts.length; idx++) {
      if (idx > 0) lines.push([]);
      const part = parts[idx]!;
      if (part) lines[lines.length - 1]!.push({ kind: token.kind, text: part });
    }
  }
  return lines;
}
