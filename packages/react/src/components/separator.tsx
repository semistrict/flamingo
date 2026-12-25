import type { ComponentProps } from "react";
import { classNames } from "../class-names.ts";

export interface SeparatorProps extends ComponentProps<"div"> {
  orientation?: "horizontal" | "vertical";
}

export function Separator({ orientation = "horizontal", className, ...props }: SeparatorProps) {
  return <div role="separator" aria-orientation={orientation} {...props} className={classNames("fl-separator", className)} />;
}
