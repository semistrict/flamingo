import { describe, expect, it } from "vitest";
import { tokenizeRules, tokenizeRulesByLine, type RulesHighlightToken } from "./highlight.ts";

function nonPlain(source: string): RulesHighlightToken[] {
  return tokenizeRules(source)
    .map((t) => (t.kind === "plain" ? { kind: t.kind, text: t.text.trim() } : t))
    .filter((t) => t.text.length > 0);
}

function reconstruct(source: string): string {
  return tokenizeRules(source)
    .map((t) => t.text)
    .join("");
}

function reconstructLines(source: string): string {
  return tokenizeRulesByLine(source)
    .map((line) => line.map((t) => t.text).join(""))
    .join("\n");
}

describe("tokenizeRules", () => {
  it("highlights functions, keywords, globals, properties, calls, and literals", () => {
    const src = `function isOrgMember() {
  let roles = request.auth.token.flamingo.roles;
  return request.auth != null && roles is list && 'reviewer' in roles && 42 >= 3.14;
}`;
    expect(reconstruct(src)).toBe(src);
    expect(nonPlain(src)).toEqual([
      { kind: "keyword", text: "function" },
      { kind: "function", text: "isOrgMember" },
      { kind: "punctuation", text: "()" },
      { kind: "punctuation", text: "{" },
      { kind: "keyword", text: "let" },
      { kind: "plain", text: "roles" },
      { kind: "operator", text: "=" },
      { kind: "builtin", text: "request" },
      { kind: "punctuation", text: "." },
      { kind: "property", text: "auth" },
      { kind: "punctuation", text: "." },
      { kind: "property", text: "token" },
      { kind: "punctuation", text: "." },
      { kind: "property", text: "flamingo" },
      { kind: "punctuation", text: "." },
      { kind: "property", text: "roles" },
      { kind: "punctuation", text: ";" },
      { kind: "keyword", text: "return" },
      { kind: "builtin", text: "request" },
      { kind: "punctuation", text: "." },
      { kind: "property", text: "auth" },
      { kind: "operator", text: "!=" },
      { kind: "boolean", text: "null" },
      { kind: "operator", text: "&&" },
      { kind: "plain", text: "roles" },
      { kind: "keyword", text: "is" },
      { kind: "type", text: "list" },
      { kind: "operator", text: "&&" },
      { kind: "string", text: "'reviewer'" },
      { kind: "keyword", text: "in" },
      { kind: "plain", text: "roles" },
      { kind: "operator", text: "&&" },
      { kind: "number", text: "42" },
      { kind: "operator", text: ">=" },
      { kind: "number", text: "3.14" },
      { kind: "punctuation", text: ";" },
      { kind: "punctuation", text: "}" },
    ]);
  });

  it("highlights match paths, namespace segments, wildcards, recursive wildcards, and allow methods", () => {
    const src = `match /flamingo:comments/{threadId}/{rest=**} {
  allow read, create, update, delete, invoke: if true;
}`;
    expect(reconstruct(src)).toBe(src);
    expect(nonPlain(src)).toEqual([
      { kind: "keyword", text: "match" },
      { kind: "path", text: "/flamingo:comments/" },
      { kind: "punctuation", text: "{" },
      { kind: "wildcard", text: "threadId" },
      { kind: "punctuation", text: "}" },
      { kind: "path", text: "/" },
      { kind: "punctuation", text: "{" },
      { kind: "wildcard", text: "rest" },
      { kind: "operator", text: "=**" },
      { kind: "punctuation", text: "}" },
      { kind: "punctuation", text: "{" },
      { kind: "keyword", text: "allow" },
      { kind: "method", text: "read" },
      { kind: "punctuation", text: "," },
      { kind: "method", text: "create" },
      { kind: "punctuation", text: "," },
      { kind: "method", text: "update" },
      { kind: "punctuation", text: "," },
      { kind: "method", text: "delete" },
      { kind: "punctuation", text: "," },
      { kind: "method", text: "invoke" },
      { kind: "operator", text: ":" },
      { kind: "keyword", text: "if" },
      { kind: "boolean", text: "true" },
      { kind: "punctuation", text: ";" },
      { kind: "punctuation", text: "}" },
    ]);
  });

  it("distinguishes expression path literals with interpolations from division", () => {
    const src = `match /teams/{teamId} {
  allow read: if exists(/teams/$(teamId)/members/$(string(request.auth.uid)))
    && (resource.data.score / 2) > 1.5e2;
}`;
    expect(reconstruct(src)).toBe(src);
    expect(nonPlain(src)).toEqual([
      { kind: "keyword", text: "match" },
      { kind: "path", text: "/teams/" },
      { kind: "punctuation", text: "{" },
      { kind: "wildcard", text: "teamId" },
      { kind: "punctuation", text: "}" },
      { kind: "punctuation", text: "{" },
      { kind: "keyword", text: "allow" },
      { kind: "method", text: "read" },
      { kind: "operator", text: ":" },
      { kind: "keyword", text: "if" },
      { kind: "builtin", text: "exists" },
      { kind: "punctuation", text: "(" },
      { kind: "path", text: "/teams/" },
      { kind: "operator", text: "$(" },
      { kind: "plain", text: "teamId" },
      { kind: "operator", text: ")" },
      { kind: "path", text: "/members/" },
      { kind: "operator", text: "$(" },
      { kind: "builtin", text: "string" },
      { kind: "punctuation", text: "(" },
      { kind: "builtin", text: "request" },
      { kind: "punctuation", text: "." },
      { kind: "property", text: "auth" },
      { kind: "punctuation", text: "." },
      { kind: "property", text: "uid" },
      { kind: "punctuation", text: ")" },
      { kind: "operator", text: ")" },
      { kind: "punctuation", text: ")" },
      { kind: "operator", text: "&&" },
      { kind: "punctuation", text: "(" },
      { kind: "builtin", text: "resource" },
      { kind: "punctuation", text: "." },
      { kind: "property", text: "data" },
      { kind: "punctuation", text: "." },
      { kind: "property", text: "score" },
      { kind: "operator", text: "/" },
      { kind: "number", text: "2" },
      { kind: "punctuation", text: ")" },
      { kind: "operator", text: ">" },
      { kind: "number", text: "1.5e2" },
      { kind: "punctuation", text: ";" },
      { kind: "punctuation", text: "}" },
    ]);
  });

  it("handles context-sensitive identifiers like get, string, math, and property names", () => {
    const src = `allow get: if get(/users/$(uid)).data.get('k', false) == false
  && resource.data.match is string
  && math.abs(-1) == int('1');`;
    expect(reconstruct(src)).toBe(src);
    expect(nonPlain(src)).toEqual([
      { kind: "keyword", text: "allow" },
      { kind: "method", text: "get" },
      { kind: "operator", text: ":" },
      { kind: "keyword", text: "if" },
      { kind: "builtin", text: "get" },
      { kind: "punctuation", text: "(" },
      { kind: "path", text: "/users/" },
      { kind: "operator", text: "$(" },
      { kind: "plain", text: "uid" },
      { kind: "operator", text: ")" },
      { kind: "punctuation", text: ")." },
      { kind: "property", text: "data" },
      { kind: "punctuation", text: "." },
      { kind: "function", text: "get" },
      { kind: "punctuation", text: "(" },
      { kind: "string", text: "'k'" },
      { kind: "punctuation", text: "," },
      { kind: "boolean", text: "false" },
      { kind: "punctuation", text: ")" },
      { kind: "operator", text: "==" },
      { kind: "boolean", text: "false" },
      { kind: "operator", text: "&&" },
      { kind: "builtin", text: "resource" },
      { kind: "punctuation", text: "." },
      { kind: "property", text: "data" },
      { kind: "punctuation", text: "." },
      { kind: "property", text: "match" },
      { kind: "keyword", text: "is" },
      { kind: "type", text: "string" },
      { kind: "operator", text: "&&" },
      { kind: "builtin", text: "math" },
      { kind: "punctuation", text: "." },
      { kind: "function", text: "abs" },
      { kind: "punctuation", text: "(" },
      { kind: "operator", text: "-" },
      { kind: "number", text: "1" },
      { kind: "punctuation", text: ")" },
      { kind: "operator", text: "==" },
      { kind: "builtin", text: "int" },
      { kind: "punctuation", text: "(" },
      { kind: "string", text: "'1'" },
      { kind: "punctuation", text: ");" },
    ]);
  });

  it("splits multi-line block comments across lines losslessly", () => {
    const src = `// line comment\n/* first\nsecond */\nmatch /a { allow read; }\n`;
    expect(reconstruct(src)).toBe(src);
    expect(reconstructLines(src)).toBe(src);
    const lines = tokenizeRulesByLine(src);
    expect(lines).toHaveLength(5);
    expect(lines[0]).toEqual([{ kind: "comment", text: "// line comment" }]);
    expect(lines[1]).toEqual([{ kind: "comment", text: "/* first" }]);
    expect(lines[2]).toEqual([{ kind: "comment", text: "second */" }]);
    expect(lines[4]).toEqual([]);
  });

  it("is lossless and non-throwing on incomplete or malformed inputs while editing", () => {
    const cases = [
      "",
      "\n\n",
      "/* unterminated comment\nnext line",
      "match /users/{uid\nallow read: if 'unterminated\n",
      "get(/users/$(request.auth\n; allow read: if true;",
      "cond ? /a/b: /c/d",
      "match /a/b// inline comment",
      "'escaped \\' quote \\\\",
      "@@@ ### ```",
      "match /",
      "match /users/{}",
      "1e+ 2.e",
    ];
    for (const src of cases) {
      expect(reconstruct(src)).toBe(src);
      expect(reconstructLines(src)).toBe(src);
      expect(tokenizeRulesByLine(src)).toHaveLength(src.split("\n").length);
    }
  });
});
