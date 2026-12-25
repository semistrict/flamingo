import { Menu as Base } from "@base-ui/react/menu";
import type { ReactElement, ReactNode } from "react";
import { authorError } from "../author-error.ts";
import { classNames } from "../class-names.ts";
import { IconSlot } from "./icon-slot.tsx";
import { triggerOf } from "./trigger.ts";

export interface MenuItem {
  label: ReactNode;
  onSelect(): void;
  icon?: ReactNode;
  /** The keys that do the same, shown at the right. The menu does not listen for them. */
  shortcut?: string;
  destructive?: boolean;
  disabled?: boolean;
}

export interface MenuProps {
  /** What opens it: `<Button icon={<Ellipsis />} label="More" />`. */
  trigger: ReactElement;
  /** `false` and `null` are left out, for items that depend on something: `canEdit && { … }`. */
  items: readonly (MenuItem | "separator" | false | null | undefined)[];
  side?: "top" | "bottom" | "left" | "right";
  align?: "start" | "center" | "end";
  className?: string;
}

/** Things to do, behind a button. */
export function Menu({ trigger, items, side = "bottom", align = "start", className }: MenuProps) {
  if (!Array.isArray(items)) {
    throw authorError('<Menu> needs items, a list such as [{ label: "Rename", onSelect: rename }, "separator"].');
  }
  return (
    <Base.Root modal={false}>
      <Base.Trigger render={triggerOf("Menu", trigger)} />
      <Base.Portal>
        <Base.Positioner className="fl-positioner" side={side} align={align} sideOffset={6} collisionPadding={8}>
          <Base.Popup className={classNames("fl-popup fl-menu", className)}>
            {items.map((item, index) => {
              if (!item) return null;
              if (item === "separator") return <Base.Separator key={index} className="fl-menu-separator" />;
              return <Entry key={index} {...item} />;
            })}
          </Base.Popup>
        </Base.Positioner>
      </Base.Portal>
    </Base.Root>
  );
}

function Entry({ label, onSelect, icon, shortcut, destructive, disabled }: MenuItem) {
  return (
    <Base.Item className={classNames("fl-menu-item", destructive && "fl-menu-item-destructive")} disabled={disabled} onClick={() => onSelect()}>
      <span className="fl-menu-label">
        <IconSlot>{icon}</IconSlot>
        {label}
      </span>
      {shortcut ? <span className="fl-menu-shortcut">{shortcut}</span> : null}
    </Base.Item>
  );
}
