import type { ComponentProps } from "react";
import { classNames } from "../class-names.ts";

export type EmptyProps = ComponentProps<"div">;

/** What a list shows when it has nothing: why, and how to add the first. */
export function Empty({ className, ...props }: EmptyProps) {
  return <div {...props} className={classNames("fl-empty", className)} />;
}
