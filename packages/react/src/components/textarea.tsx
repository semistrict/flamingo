import type { ComponentProps } from "react";
import { classNames } from "../class-names.ts";
import { useFieldControl } from "./field.tsx";

export type TextareaProps = ComponentProps<"textarea">;

export function Textarea({ className, ...props }: TextareaProps) {
  return <textarea {...props} {...useFieldControl(props)} className={classNames("fl-textarea", className)} />;
}
