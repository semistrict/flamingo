import { Tooltip as Base } from "@base-ui/react/tooltip";
import { useId, useState, type ReactElement, type ReactNode } from "react";
import { triggerOf } from "./trigger.ts";

export interface TooltipProps {
  /** Text. It cannot be clicked, and touch screens do not show it: put nothing in it that is needed. */
  content: ReactNode;
  side?: "top" | "bottom" | "left" | "right";
  /** The one element it is about. */
  children: ReactElement;
}

/** A few words about an element, on hover and focus. */
export function Tooltip({ content, side = "top", children }: TooltipProps) {
  const id = useId();
  const [open, setOpen] = useState(false);
  return (
    <Base.Root open={open} onOpenChange={(next) => setOpen(next)}>
      {/* An empty title keeps an icon button from showing the browser's own tooltip as well. */}
      <Base.Trigger title="" aria-describedby={open ? id : undefined} delay={400} render={triggerOf("Tooltip", children)} />
      <Base.Portal>
        <Base.Positioner className="fl-positioner" side={side} sideOffset={6} collisionPadding={8}>
          <Base.Popup id={id} role="tooltip" className="fl-popup fl-tooltip">
            {content}
          </Base.Popup>
        </Base.Positioner>
      </Base.Portal>
    </Base.Root>
  );
}
