import { reportToAuthor } from "../author-error.ts";

/**
 * Tell the author of a prop that a component does not have, where another library's has it, or this one's
 * once had: React would pass it on to the page, or drop it, and nothing would say why it does not work.
 */
export function reportMisnamed(component: string, props: object, instead: Readonly<Record<string, string>>): void {
  if (process.env.NODE_ENV === "production") return;
  for (const [prop, right] of Object.entries(instead)) {
    if ((props as Record<string, unknown>)[prop] !== undefined) reportToAuthor(`<${component}> has no "${prop}". Write ${right}.`);
  }
}
