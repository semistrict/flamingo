import type { ComponentProps } from "react";
import { classNames } from "../class-names.ts";

export type KbdProps = ComponentProps<"kbd">;

/** A key to press. */
export function Kbd({ className, ...props }: KbdProps) {
  return <kbd {...props} className={classNames("fl-kbd", className)} />;
}
