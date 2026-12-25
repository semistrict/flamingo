import { isValidElement, type ReactElement } from "react";
import { authorError } from "../author-error.ts";

/** The element a popup opens from. Base UI adds to its props, so it must be one element, not text or several. */
export function triggerOf(component: string, trigger: unknown): ReactElement<Record<string, unknown>> {
  if (isValidElement<Record<string, unknown>>(trigger)) return trigger;
  throw authorError(`<${component}> opens from one element, such as <Button>Open</Button>, and got ${describe(trigger)}.`);
}

function describe(value: unknown): string {
  if (Array.isArray(value)) return `${value.length} of them`;
  if (typeof value === "function") return "a component: write <Name /> rather than Name";
  return value == null || typeof value === "boolean" ? "nothing" : JSON.stringify(value) ?? typeof value;
}
