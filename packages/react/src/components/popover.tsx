import { Popover as Base } from "@base-ui/react/popover";
import type { ComponentProps, ReactNode } from "react";
import { classNames } from "../class-names.ts";
import { asElement, type AsElement } from "./as-element.ts";
import { reportMisnamed } from "./misnamed.ts";
import { part } from "./part.tsx";
import { placed, type OpenProps, type PopupProps } from "./popup.ts";

export interface PopoverProps extends OpenProps {
  children?: ReactNode;
}

/** Any content, beside what opened it: a small form, details. */
export function Popover(props: PopoverProps) {
  reportMisnamed("Popover", props, { trigger: "<PopoverTrigger> and <PopoverContent> in it" });
  return <Base.Root {...props} />;
}

export interface PopoverTriggerProps extends Omit<ComponentProps<"button">, "children">, AsElement {}

/** What opens it: `<PopoverTrigger render={<Button variant="outline" />}>Filter</PopoverTrigger>`. */
export function PopoverTrigger(props: PopoverTriggerProps) {
  return <Base.Trigger {...asElement("PopoverTrigger", props)} />;
}

/** What opens. Without a `PopoverTitle`, say what it is in `aria-label`. */
export function PopoverContent({ className, ...props }: PopupProps) {
  const [place, popup] = placed(props);
  return (
    <Base.Portal>
      <Base.Positioner {...place}>
        <Base.Popup {...popup} className={classNames("fl-popup fl-popover", className)} />
      </Base.Positioner>
    </Base.Portal>
  );
}

export const PopoverHeader = part("PopoverHeader", "div", "fl-popover-header");

export function PopoverTitle({ className, ...props }: ComponentProps<"h2">) {
  return <Base.Title {...props} className={classNames("fl-popover-title", className)} />;
}

export function PopoverDescription({ className, ...props }: ComponentProps<"p">) {
  return <Base.Description {...props} className={classNames("fl-popover-description", className)} />;
}
