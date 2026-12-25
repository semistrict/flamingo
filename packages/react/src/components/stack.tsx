import type { ComponentProps } from "react";
import { classNames } from "../class-names.ts";

export interface StackProps extends ComponentProps<"div"> {
  gap?: "xs" | "sm" | "md" | "lg";
}

/** Things below each other. */
export function Stack({ gap = "md", className, ...props }: StackProps) {
  return <div {...props} className={classNames("fl-stack", gap !== "md" && `fl-stack-${gap}`, className)} />;
}
