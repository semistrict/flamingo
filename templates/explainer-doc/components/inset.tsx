import type { ComponentProps } from "react";

/** One thing of a list in a card. */
export function Inset({ className = "", ...props }: ComponentProps<"div">) {
  return <div className={`flex items-center gap-2 rounded-md border bg-background px-3 py-2 text-[13px] ${className}`} {...props} />;
}
