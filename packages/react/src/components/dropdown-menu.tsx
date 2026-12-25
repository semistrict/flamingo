import { Menu as Base } from "@base-ui/react/menu";
import type { ComponentProps, ReactNode } from "react";
import { classNames } from "../class-names.ts";
import { asElement, type AsElement } from "./as-element.ts";
import { Icon } from "./icon.tsx";
import { reportMisnamed } from "./misnamed.ts";
import { part } from "./part.tsx";
import { placed, type OpenProps, type PopupProps } from "./popup.ts";

export interface DropdownMenuProps extends OpenProps {
  children?: ReactNode;
}

/** Things to do, behind a button. The page stays usable beside it. */
export function DropdownMenu(props: DropdownMenuProps) {
  return <Base.Root modal={false} {...props} />;
}

export interface DropdownMenuTriggerProps extends Omit<ComponentProps<"button">, "children">, AsElement {}

/** What opens it: `<DropdownMenuTrigger render={<Button size="icon" aria-label="More" />}><Ellipsis /></DropdownMenuTrigger>`. */
export function DropdownMenuTrigger(props: DropdownMenuTriggerProps) {
  return <Base.Trigger {...asElement("DropdownMenuTrigger", props)} />;
}

/** What opens. */
export function DropdownMenuContent({ align = "start", className, ...props }: PopupProps) {
  const [place, popup] = placed({ align, ...props });
  return (
    <Base.Portal>
      <Base.Positioner {...place}>
        <Base.Popup {...popup} className={classNames("fl-popup fl-menu", className)} />
      </Base.Positioner>
    </Base.Portal>
  );
}

export interface DropdownMenuItemProps extends Omit<ComponentProps<"div">, "children">, AsElement {
  variant?: "default" | "destructive";
  disabled?: boolean;
  /** Room before the words, to be in line with items that have an icon. */
  inset?: boolean;
  /** `false` keeps the menu open. */
  closeOnClick?: boolean;
}

/** Something to do: an icon if there is one, the words, and a `DropdownMenuShortcut`. For a link: `render={<a href="/tasks" />}`. */
export function DropdownMenuItem({ variant, inset, className, ...props }: DropdownMenuItemProps) {
  reportMisnamed("DropdownMenuItem", props, { onSelect: "onClick={() => …}" });
  return <Base.Item {...asElement("DropdownMenuItem", props)} className={itemLook(className, inset, variant === "destructive" && "fl-menu-item-destructive")} />;
}

const itemLook = (className?: string, inset?: boolean, more?: string | false) => classNames("fl-menu-item fl-menu-action", more, inset && "fl-menu-inset", className);

export interface DropdownMenuCheckboxItemProps extends ComponentProps<"div"> {
  checked?: boolean;
  defaultChecked?: boolean;
  onCheckedChange?(checked: boolean): void;
  disabled?: boolean;
}

/** Something that is on or off. The menu stays open. */
export function DropdownMenuCheckboxItem({ className, children, onCheckedChange, ...props }: DropdownMenuCheckboxItemProps) {
  return (
    <Base.CheckboxItem {...props} onCheckedChange={(checked) => onCheckedChange?.(checked)} className={itemLook(className)}>
      {children}
      <Base.CheckboxItemIndicator className="fl-select-check">
        <Icon name="check" size={14} />
      </Base.CheckboxItemIndicator>
    </Base.CheckboxItem>
  );
}

export interface DropdownMenuRadioGroupProps extends Omit<ComponentProps<"div">, "defaultValue"> {
  value?: string;
  defaultValue?: string;
  /** Called with the value itself, not an event. */
  onValueChange?(value: string): void;
}

/** One of several: `DropdownMenuRadioItem`s, each with a `value`. */
export function DropdownMenuRadioGroup({ onValueChange, ...props }: DropdownMenuRadioGroupProps) {
  return <Base.RadioGroup {...props} onValueChange={(value: string) => onValueChange?.(value)} />;
}

export interface DropdownMenuRadioItemProps extends ComponentProps<"div"> {
  value: string;
  disabled?: boolean;
}

export function DropdownMenuRadioItem({ className, children, ...props }: DropdownMenuRadioItemProps) {
  return (
    <Base.RadioItem {...props} className={itemLook(className)}>
      {children}
      <Base.RadioItemIndicator className="fl-select-check">
        <Icon name="check" size={14} />
      </Base.RadioItemIndicator>
    </Base.RadioItem>
  );
}

/** Items that belong together, with a `DropdownMenuLabel`. */
export function DropdownMenuGroup(props: ComponentProps<"div">) {
  return <Base.Group {...props} />;
}

export interface DropdownMenuLabelProps extends ComponentProps<"div"> {
  inset?: boolean;
}

/** The heading of the group it is in, or just words. */
export function DropdownMenuLabel({ inset, className, ...props }: DropdownMenuLabelProps) {
  return <div {...props} className={classNames("fl-menu-heading", inset && "fl-menu-inset", className)} />;
}

export function DropdownMenuSeparator({ className, ...props }: ComponentProps<"div">) {
  return <Base.Separator {...props} className={classNames("fl-menu-separator", className)} />;
}

/** The keys that do the same, at the right of an item. The menu does not listen for them. */
export const DropdownMenuShortcut = part("DropdownMenuShortcut", "span", "fl-menu-shortcut");

/** A menu in the menu: a `DropdownMenuSubTrigger` and a `DropdownMenuSubContent`. */
export function DropdownMenuSub(props: DropdownMenuProps) {
  return <Base.SubmenuRoot {...props} />;
}

export interface DropdownMenuSubTriggerProps extends ComponentProps<"div"> {
  inset?: boolean;
  disabled?: boolean;
}

export function DropdownMenuSubTrigger({ inset, className, children, ...props }: DropdownMenuSubTriggerProps) {
  return (
    <Base.SubmenuTrigger {...props} className={itemLook(className, inset)}>
      {children}
      <span className="fl-menu-more">
        <Icon name="next" size={14} />
      </span>
    </Base.SubmenuTrigger>
  );
}

export function DropdownMenuSubContent({ side = "right", sideOffset = 2, alignOffset = -5, ...props }: PopupProps) {
  return <DropdownMenuContent side={side} sideOffset={sideOffset} alignOffset={alignOffset} {...props} />;
}
