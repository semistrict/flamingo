import type { ComponentProps } from "react";
import { classNames } from "../class-names.ts";
import { reportMisnamed } from "./misnamed.ts";
import { part } from "./part.tsx";

export interface CardProps extends ComponentProps<"div"> {
  size?: "default" | "sm";
}

/** A box for what belongs together: `CardHeader` with a `CardTitle`, `CardContent` and `CardFooter`, or anything else. */
export function Card({ size = "default", className, ...props }: CardProps) {
  reportMisnamed("Card", props, {
    title: "<Card><CardHeader><CardTitle>…</CardTitle></CardHeader><CardContent>…</CardContent></Card>",
    description: "<CardDescription> in its <CardHeader>",
    actions: "<CardAction> in its <CardHeader>",
    footer: "<CardFooter> in it",
  });
  return <div {...props} className={classNames("fl-card", size === "sm" && "fl-card-sm", className)} />;
}

export const CardHeader = part("CardHeader", "div", "fl-card-header");
export const CardTitle = part("CardTitle", "h2", "fl-card-title");
export const CardDescription = part("CardDescription", "p", "fl-card-description");
/** At the right of the header: a button, a menu. */
export const CardAction = part("CardAction", "div", "fl-card-action");
export const CardContent = part("CardContent", "div", "fl-card-body");
/** Below the content: buttons, at the right. */
export const CardFooter = part("CardFooter", "div", "fl-card-footer");
