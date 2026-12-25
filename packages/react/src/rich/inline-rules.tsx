import { Fragment, type ReactNode } from "react";
import type { InlineRule } from "./markdown.tsx";

/** `text`, with an element for each match of a rule. An earlier rule takes what a later one would match, too. */
export function applyRules(text: string, rules: readonly InlineRule[] = []): ReactNode {
  const [rule, ...rest] = rules;
  if (!rule || !text) return text;
  const { source, flags } = rule.match;
  const parts: ReactNode[] = [];
  let end = 0;
  for (const match of text.matchAll(new RegExp(source, flags.includes("g") ? flags : `${flags}g`))) {
    if (!match[0]) continue;
    parts.push(applyRules(text.slice(end, match.index), rest), rule.render(match));
    end = match.index + match[0].length;
  }
  if (!parts.length) return applyRules(text, rest);
  parts.push(applyRules(text.slice(end), rest));
  return parts.map((part, index) => <Fragment key={index}>{part}</Fragment>);
}
