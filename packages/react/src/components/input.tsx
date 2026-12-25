import type { ComponentProps } from "react";
import { classNames } from "../class-names.ts";
import { useFieldControl } from "./field.tsx";

export interface InputProps extends Omit<ComponentProps<"input">, "size"> {
  size?: "sm" | "md";
}

export function Input({ size = "md", className, ...props }: InputProps) {
  return <input {...props} {...useFieldControl(props)} className={classNames("fl-input", size === "sm" && "fl-input-sm", className)} />;
}
