import type { ComponentProps } from "react";

/** Where something that opens is placed, beside what opened it. */
export interface Placement {
  side?: "top" | "bottom" | "left" | "right";
  align?: "start" | "center" | "end";
  /** Pixels between the two. */
  sideOffset?: number;
  alignOffset?: number;
}

export interface PopupProps extends ComponentProps<"div">, Placement {}

/** Whether it is open: without these it knows by itself, with `open` the page decides. */
export interface OpenProps {
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?(open: boolean): void;
}

/** What of the props is for Base UI's positioner, and what for the popup in it. */
export function placed({ side = "bottom", align = "center", sideOffset = 6, alignOffset, ...popup }: PopupProps) {
  return [{ side, align, sideOffset, alignOffset, collisionPadding: 8, className: "fl-positioner" }, popup] as const;
}
