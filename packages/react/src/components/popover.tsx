import { Popover as Base } from "@base-ui/react/popover";
import { useState, type ReactElement, type ReactNode } from "react";
import { classNames } from "../class-names.ts";
import { triggerOf } from "./trigger.ts";

export interface PopoverProps {
  /** What opens it: `<Button>Filter</Button>`. */
  trigger: ReactElement;
  side?: "top" | "bottom" | "left" | "right";
  align?: "start" | "center" | "end";
  /** What it is, read aloud when it opens. */
  "aria-label"?: string;
  className?: string;
  /** The content, or a function that gets `close`: `{(close) => <Button onClick={close}>Done</Button>}`. */
  children: ReactNode | ((close: () => void) => ReactNode);
}

/** Any content, beside what opened it: a small form, details. */
export function Popover({ trigger, side = "bottom", align = "start", className, children, ...props }: PopoverProps) {
  const [open, setOpen] = useState(false);
  return (
    <Base.Root open={open} onOpenChange={(next) => setOpen(next)}>
      <Base.Trigger render={triggerOf("Popover", trigger)} />
      <Base.Portal>
        <Base.Positioner className="fl-positioner" side={side} align={align} sideOffset={6} collisionPadding={8}>
          <Base.Popup aria-label={props["aria-label"]} className={classNames("fl-popup fl-popover", className)}>
            {typeof children === "function" ? children(() => setOpen(false)) : children}
          </Base.Popup>
        </Base.Positioner>
      </Base.Portal>
    </Base.Root>
  );
}
