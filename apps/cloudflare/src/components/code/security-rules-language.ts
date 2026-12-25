import type { ResolvedLanguage } from "@pierre/diffs/worker";

export const SECURITY_RULES_LANGUAGE = "flamingo-rules";

/** Flamingo's Security Rules (`flamingo.rules`), as a TextMate grammar. */
export const securityRulesGrammar: ResolvedLanguage["data"][number] = {
  name: SECURITY_RULES_LANGUAGE,
  displayName: "Security Rules",
  scopeName: "source.flamingo-rules",
  patterns: [{ include: "#comments" }, { include: "#match" }, { include: "#allow" }, { include: "#function" }, { include: "#expression" }],
  repository: {
    comments: {
      patterns: [
        { name: "comment.line.double-slash", match: "//.*$" },
        { name: "comment.block", begin: "/\\*", end: "\\*/" },
      ],
    },
    match: {
      begin: "\\b(match)\\s+(?=/)",
      beginCaptures: { 1: { name: "keyword.control" } },
      end: "(?=\\s|$)",
      patterns: [
        {
          match: "(\\{)(\\w+)(=\\*\\*)?(\\})",
          captures: {
            1: { name: "punctuation.definition.template-expression.begin" },
            2: { name: "variable.parameter" },
            3: { name: "keyword.operator" },
            4: { name: "punctuation.definition.template-expression.end" },
          },
        },
        { name: "string.unquoted", match: "[^\\s{}]+" },
      ],
    },
    allow: {
      begin: "\\b(allow)\\b",
      beginCaptures: { 1: { name: "keyword.control" } },
      end: "(?=[:;}])|$",
      patterns: [{ include: "#comments" }, { name: "support.function", match: "\\b[a-z]+\\b" }],
    },
    function: {
      match: "\\b(function)\\s+(\\w+)",
      captures: { 1: { name: "storage.type.function" }, 2: { name: "entity.name.function" } },
    },
    expression: {
      patterns: [
        { name: "keyword.control", match: "\\b(?:if|return)\\b" },
        { name: "storage.type", match: "\\blet\\b" },
        { name: "keyword.operator.expression", match: "\\b(?:in|is)\\b" },
        { name: "constant.language", match: "\\b(?:true|false|null)\\b" },
        { name: "constant.numeric", match: "\\b\\d+(?:\\.\\d+)?(?:[eE][+-]?\\d+)?\\b" },
        { name: "string.quoted.single", begin: "'", end: "'|$", patterns: [{ include: "#escape" }] },
        { name: "string.quoted.double", begin: '"', end: '"|$', patterns: [{ include: "#escape" }] },
        { name: "entity.name.function", match: "\\b\\w+(?=\\s*\\()" },
        { name: "variable.language", match: "(?<!\\.)\\b(?:request|resource)\\b" },
        { name: "keyword.operator", match: "&&|\\|\\||[=!<>]=|[<>!+*%?:-]" },
      ],
    },
    escape: { name: "constant.character.escape", match: "\\\\(?:u[0-9a-fA-F]{4}|.)" },
  },
};
