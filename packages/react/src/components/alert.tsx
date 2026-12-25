import type { ComponentProps } from "react";
import { classNames } from "../class-names.ts";
import { reportMisnamed } from "./misnamed.ts";
import { part } from "./part.tsx";

export interface AlertProps extends ComponentProps<"div"> {
  variant?: "default" | "destructive" | "success" | "warning" | "info";
}

/** Something to know that stays on the page: a problem, a notice. An icon, an `AlertTitle`, an `AlertDescription`, or only words. For what passes, `toast()`. */
export function Alert({ variant = "default", className, ...props }: AlertProps) {
  reportMisnamed("Alert", props, {
    title: "<Alert><AlertTitle>…</AlertTitle><AlertDescription>…</AlertDescription></Alert>",
    description: "<AlertDescription> in it",
    action: "<AlertAction> in it",
  });
  return <div role="alert" {...props} className={classNames("fl-alert", variant !== "default" && `fl-alert-${variant}`, className)} />;
}

export const AlertTitle = part("AlertTitle", "div", "fl-alert-title");
export const AlertDescription = part("AlertDescription", "div", "fl-alert-description");
/** At its right: a button, such as "Try again". */
export const AlertAction = part("AlertAction", "div", "fl-alert-action");
