import type { ComponentProps } from "react";
import { classNames } from "../class-names.ts";
import { part } from "./part.tsx";

/** What a list shows when it has nothing: why, and how to add the first. A text will do, or the parts below. */
export const Empty = part("Empty", "div", "fl-empty");
export const EmptyHeader = part("EmptyHeader", "div", "fl-empty-header");
export const EmptyTitle = part("EmptyTitle", "div", "fl-empty-title");
export const EmptyDescription = part("EmptyDescription", "div", "fl-empty-description");
/** Below the header: a button that adds the first. */
export const EmptyContent = part("EmptyContent", "div", "fl-empty-content");

export interface EmptyMediaProps extends ComponentProps<"div"> {
  /** `icon` puts an icon on a tile. */
  variant?: "default" | "icon";
}

export function EmptyMedia({ variant = "default", className, ...props }: EmptyMediaProps) {
  return <div {...props} className={classNames("fl-empty-media", variant === "icon" && "fl-empty-icon", className)} />;
}
