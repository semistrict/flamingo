import type { ComponentProps } from "react";
import { classNames } from "../class-names.ts";

export interface RowProps extends ComponentProps<"div"> {
  gap?: "xs" | "sm" | "md" | "lg";
  /** The first at the left edge, the last at the right. */
  between?: boolean;
  /** Stay on one line where it is narrow, too. */
  nowrap?: boolean;
}

/** Things beside each other, on more lines where there is no room. */
export function Row({ gap = "md", between, nowrap, className, ...props }: RowProps) {
  return (
    <div
      {...props}
      className={classNames("fl-row", gap !== "md" && `fl-row-${gap}`, between && "fl-row-between", nowrap && "fl-row-nowrap", className)}
    />
  );
}
