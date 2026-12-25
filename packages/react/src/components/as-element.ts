import { isValidElement, type ReactElement, type ReactNode } from "react";
import { authorError } from "../author-error.ts";

/** For a part that is to be another element than its own, such as a link that looks like a button. */
export interface AsElement {
  /** The element to be: `<DialogTrigger render={<Button />}>Open</DialogTrigger>`. */
  render?: ReactElement;
  /** The same, with that element as the only child: `<DialogTrigger asChild><Button>Open</Button></DialogTrigger>`. */
  asChild?: boolean;
  children?: ReactNode;
}

type Element = ReactElement<Record<string, unknown>>;

type Resolved<Props> = Omit<Props, keyof AsElement> & { render?: Element; children?: ReactNode };

/** The props with `render` alone, which is what Base UI knows. */
export function asElement<Props extends AsElement>(component: string, { asChild, render, children, ...rest }: Props): Resolved<Props> {
  // With `asChild`, the element's own children stay, as none are given here.
  const element = asChild ? { render: oneElement(component, "asChild", children) } : { render: render && oneElement(component, "render", render), children };
  return { ...rest, ...element };
}

function oneElement(component: string, prop: string, value: unknown): Element {
  if (isValidElement<Record<string, unknown>>(value)) return value;
  throw authorError(`<${component} ${prop}> takes one element, such as <Button>Open</Button>, and got ${describe(value)}.`);
}

function describe(value: unknown): string {
  if (Array.isArray(value)) return `${value.length} of them`;
  if (typeof value === "function") return "a component: write <Name /> rather than Name";
  return value == null || typeof value === "boolean" ? "nothing" : (JSON.stringify(value) ?? typeof value);
}
