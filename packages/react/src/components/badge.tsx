import { useRender } from "@base-ui/react/use-render";
import type { ComponentProps } from "react";
import { classNames } from "../class-names.ts";
import { asElement, type AsElement } from "./as-element.ts";

export interface BadgeProps extends Omit<ComponentProps<"span">, "children">, AsElement {
  /** `default` has the theme's main color, `secondary` is plain. */
  variant?: "default" | "secondary" | "outline" | "ghost" | "link" | "success" | "warning" | "info" | "destructive";
}

export function Badge({ variant = "default", className, ...given }: BadgeProps) {
  const { render, ...props } = asElement("Badge", given);
  return useRender({ defaultTagName: "span", render, props: { ...props, className: classNames("fl-badge", LOOKS[variant], className) } });
}

const LOOKS = {
  default: "fl-badge-primary",
  secondary: null,
  outline: "fl-badge-outline",
  ghost: "fl-badge-ghost",
  link: "fl-badge-link",
  success: "fl-badge-success",
  warning: "fl-badge-warning",
  info: "fl-badge-info",
  destructive: "fl-badge-destructive",
} as const;
