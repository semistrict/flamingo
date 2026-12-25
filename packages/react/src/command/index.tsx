/** `flamingo/command`: a list of things to do or go to, found by typing. The parts are named as in shadcn/ui. */
import { Command as Base } from "cmdk";
import type { ComponentProps, ReactNode } from "react";
import { classNames } from "../class-names.ts";
import { Icon } from "../components/icon.tsx";
import { Panel } from "../components/panel.tsx";

export interface CommandProps extends Omit<ComponentProps<"div">, "onSelect" | "defaultValue"> {
  /** What it is, read aloud. */
  label?: string;
  /** Turn it off when the page does the search itself, and renders only what was found. */
  shouldFilter?: boolean;
  /** How well an item fits the search: 0 hides it, 1 puts it first. */
  filter?(value: string, search: string, keywords?: string[]): number;
  /** The `value` of the highlighted item, when the page decides it. */
  value?: string;
  onValueChange?(value: string): void;
  /** Whether the arrow keys go from the last item on to the first. */
  loop?: boolean;
}

/** A search field and what it finds, as part of the page. `<CommandDialog>` is the same above it. */
export function Command({ className, ...props }: CommandProps) {
  return <Base {...props} className={classNames("fl-command", className)} />;
}

export interface CommandDialogProps {
  open: boolean;
  onOpenChange(open: boolean): void;
  /** What it is, read aloud. */
  title?: string;
  className?: string;
  children?: ReactNode;
}

/** The command palette. Open it with `useShortcuts({ "mod+k": () => setOpen(true) })`, and with a button, as phones have no keys. */
export function CommandDialog({ open, onOpenChange, title = "Command palette", className, children }: CommandDialogProps) {
  return (
    <Panel look={DIALOG} open={open} onClose={() => onOpenChange(false)} aria-label={title} className={classNames("fl-command-dialog", className)}>
      <Command label={title} loop>
        {children}
      </Command>
    </Panel>
  );
}

const DIALOG = { component: "CommandDialog", panel: "fl-dialog", viewport: "fl-dialog-viewport fl-command-viewport", away: "down" } as const;

export interface CommandInputProps extends Omit<ComponentProps<"input">, "value" | "onChange" | "type"> {
  value?: string;
  /** Called with the text itself, not an event. */
  onValueChange?(search: string): void;
}

export function CommandInput({ className, ...props }: CommandInputProps) {
  return (
    <div className="fl-command-search">
      <Icon name="search" size={16} />
      <Base.Input {...props} className={classNames("fl-command-input", className)} />
    </div>
  );
}

export function CommandList({ className, ...props }: ComponentProps<"div">) {
  return <Base.List {...props} className={classNames("fl-command-list", className)} />;
}

/** Shown when nothing fits the search. */
export function CommandEmpty({ className, ...props }: ComponentProps<"div">) {
  return <Base.Empty {...props} className={classNames("fl-command-empty", className)} />;
}

export interface CommandGroupProps extends Omit<ComponentProps<"div">, "value"> {
  heading?: ReactNode;
  value?: string;
}

/** Items under a heading. Hidden when none of them fits the search. */
export function CommandGroup({ className, ...props }: CommandGroupProps) {
  return <Base.Group {...props} className={classNames("fl-command-group", className)} />;
}

export interface CommandItemProps extends Omit<ComponentProps<"div">, "onSelect" | "value"> {
  /** With Enter, a click or a finger. */
  onSelect?(value: string): void;
  /** What the search looks in, and no other item has. By default the item's text. */
  value?: string;
  /** Other words to be found by. */
  keywords?: string[];
  disabled?: boolean;
  /** Shown whatever the search is. */
  forceMount?: boolean;
}

export function CommandItem({ className, ...props }: CommandItemProps) {
  return <Base.Item {...props} className={classNames("fl-menu-item fl-command-item", className)} />;
}

export function CommandSeparator({ className, ...props }: ComponentProps<"div">) {
  return <Base.Separator {...props} className={classNames("fl-menu-separator", className)} />;
}

/** The keys that do the same, at the right of an item. The palette does not listen for them. */
export function CommandShortcut({ className, ...props }: ComponentProps<"span">) {
  return <span {...props} className={classNames("fl-menu-shortcut", className)} />;
}
