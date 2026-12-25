import type { ComponentProps } from "react";
import { classNames } from "../class-names.ts";

export interface BadgeProps extends ComponentProps<"span"> {
  variant?: "neutral" | "primary" | "success" | "warning" | "info" | "destructive";
}

export function Badge({ variant = "neutral", className, ...props }: BadgeProps) {
  return <span {...props} className={classNames("fl-badge", variant !== "neutral" && `fl-badge-${variant}`, className)} />;
}
