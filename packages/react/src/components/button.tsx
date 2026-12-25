import type { ComponentProps, ReactNode } from "react";
import { reportToAuthor } from "../author-error.ts";
import { classNames } from "../class-names.ts";
import { IconSlot } from "./icon-slot.tsx";

export interface ButtonProps extends ComponentProps<"button"> {
  /** `primary` for the main thing to do on the page. Without one, a plain bordered button. */
  variant?: "primary" | "secondary" | "ghost" | "destructive";
  size?: "sm" | "md" | "lg";
  /** An element such as `<Plus size={15} />`, before the text, or alone with a `label`. */
  icon?: ReactNode;
  /** What a button that shows only an icon does. Read aloud, and shown on hover. */
  label?: string;
}

/** A `<button>`. As there, it submits the form it is in unless `type="button"`. */
export function Button({ variant, size = "md", icon, label, className, children, title, ...props }: ButtonProps) {
  const onlyIcon = icon != null && (children == null || children === false);
  if (onlyIcon && !label && !props["aria-label"] && !props["aria-labelledby"]) {
    reportToAuthor('A <Button> with only an icon needs a label that says what it does: <Button icon={<Trash />} label="Delete" />.');
  }
  return (
    <button
      aria-label={label}
      title={title ?? (onlyIcon ? label : undefined)}
      {...props}
      className={classNames("fl-btn", variant && `fl-btn-${variant}`, size !== "md" && `fl-btn-${size}`, onlyIcon && "fl-btn-icon", className)}
    >
      <IconSlot>{icon}</IconSlot>
      {children}
    </button>
  );
}
