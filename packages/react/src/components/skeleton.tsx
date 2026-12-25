import type { ComponentProps } from "react";
import { classNames } from "../class-names.ts";

export interface SkeletonProps extends ComponentProps<"span"> {
  width?: number | string;
  height?: number | string;
}

/** The place of something that is still loading. */
export function Skeleton({ width, height, className, style, ...props }: SkeletonProps) {
  return <span aria-hidden="true" {...props} className={classNames("fl-skeleton", className)} style={{ width, height, ...style }} />;
}
