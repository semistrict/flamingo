import type { ComponentProps } from "react";
import { classNames } from "../class-names.ts";

export type PageProps = ComponentProps<"main">;

/** The page's content, centered and with room around it. */
export function Page({ className, ...props }: PageProps) {
  return <main {...props} className={classNames("fl-page", className)} />;
}
