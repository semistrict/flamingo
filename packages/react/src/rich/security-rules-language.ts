import type { HLJSApi, Language } from "highlight.js";

/** Flamingo's Security Rules, for `<Code lang="rules">`. */
export function securityRules(hljs: HLJSApi): Language {
  const path = { scope: "string", begin: /(?<=\bmatch\s+)\//, end: /(?=\s|$)/ };
  return {
    name: "Security Rules",
    keywords: {
      keyword: "match allow if function return let in is",
      literal: "true false null",
      built_in: "request resource get exists getAfter existsAfter",
    },
    contains: [
      hljs.C_LINE_COMMENT_MODE,
      hljs.C_BLOCK_COMMENT_MODE,
      hljs.APOS_STRING_MODE,
      hljs.QUOTE_STRING_MODE,
      hljs.C_NUMBER_MODE,
      path,
      { begin: [/\bfunction/, /\s+/, /\w+/], beginScope: { 1: "keyword", 3: "title.function" } },
    ],
  };
}
