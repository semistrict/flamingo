import { useRender } from "@base-ui/react/use-render";
import { isValidElement, type ComponentProps, type ReactNode } from "react";
import { reportToAuthor } from "../author-error.ts";
import { classNames } from "../class-names.ts";
import { asElement, type AsElement } from "./as-element.ts";
import { reportMisnamed } from "./misnamed.ts";

export interface ButtonProps extends Omit<ComponentProps<"button">, "children">, AsElement {
  /** `default` is for the main thing to do on the page, `outline` for most others. */
  variant?: "default" | "outline" | "secondary" | "ghost" | "destructive" | "link";
  /** The `icon` sizes are square, for an icon without words. Say what it does in `aria-label`, which also shows on hover. */
  size?: "default" | "xs" | "sm" | "lg" | "icon" | "icon-xs" | "icon-sm" | "icon-lg";
}

/** A `<button>`. As there, it submits the form it is in unless `type="button"`. For a link: `render={<a href="/tasks" />}`. */
export function Button({ variant = "default", size = "default", className, title, ...given }: ButtonProps) {
  const { render, ...props } = asElement("Button", given);
  const label = props["aria-label"];
  const square = size.startsWith("icon");
  reportMisnamed("Button", given, { icon: "the icon as a child: <Button><Plus /> Add</Button>", label: '<Button size="icon" aria-label="Delete"><Trash2 /></Button>' });
  if (square && !label && !props["aria-labelledby"] && !hasWords(props.children ?? render?.props.children as ReactNode)) {
    reportToAuthor('A <Button> with only an icon needs an aria-label that says what it does: <Button size="icon" aria-label="Delete"><Trash2 /></Button>.');
  }
  const look = { ...props, title: title ?? (square ? label : undefined), className: classNames("fl-btn", VARIANTS[variant], SIZES[size], className) };
  // Base UI would give a button of its own `type="button"`, and then it sends no form.
  return useRender({ render: render ?? <button />, props: look });
}

const VARIANTS = {
  default: "fl-btn-primary",
  outline: null,
  secondary: "fl-btn-secondary",
  ghost: "fl-btn-ghost",
  destructive: "fl-btn-destructive",
  link: "fl-btn-link",
} as const;

const SIZES = {
  default: null,
  xs: "fl-btn-xs",
  sm: "fl-btn-sm",
  lg: "fl-btn-lg",
  icon: "fl-btn-icon",
  "icon-xs": "fl-btn-icon fl-btn-xs",
  "icon-sm": "fl-btn-icon fl-btn-sm",
  "icon-lg": "fl-btn-icon fl-btn-lg",
} as const;

/** Whether there is text in it, such as one that only screen readers get. */
function hasWords(children: ReactNode): boolean {
  if (typeof children === "string" || typeof children === "number") return String(children).trim() !== "";
  if (Array.isArray(children)) return children.some(hasWords);
  return isValidElement<{ children?: ReactNode; "aria-label"?: string }>(children) && (!!children.props["aria-label"] || hasWords(children.props.children));
}
