import { createElement, type ComponentProps, type FunctionComponent, type JSX } from "react";
import { classNames } from "../class-names.ts";

/** A part that is an element with a look, such as `CardHeader` or `TableRow`. It takes all that the element does. */
export function part<Tag extends keyof JSX.IntrinsicElements>(name: string, tag: Tag, look?: string): FunctionComponent<ComponentProps<Tag>> {
  const Part = ({ className, ...props }: { className?: string }) => createElement(tag, { ...props, className: classNames(look, className) || undefined });
  Part.displayName = name;
  return Part as FunctionComponent<ComponentProps<Tag>>;
}
