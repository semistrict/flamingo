import type { ReactNode } from "react";
import { authorError } from "../author-error.ts";

/** The text a component takes as its children. JSX joins `{a} and {b}` from several, all text. */
export function textOf(component: string, children: ReactNode): string {
  if (children == null || typeof children === "boolean") return "";
  if (typeof children === "string" || typeof children === "number") return String(children);
  if (Array.isArray(children)) return children.map((child: ReactNode) => textOf(component, child)).join("");
  throw authorError(`<${component}> takes text, not elements: <${component}>{text}</${component}>, or a template string in braces.`);
}
