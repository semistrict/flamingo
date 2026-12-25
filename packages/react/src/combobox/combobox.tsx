/** One or several of many options, found by typing. The parts are named as in shadcn/ui. */
import { Combobox as Base } from "@base-ui/react/combobox";
import { useRef, type ComponentProps, type ReactElement, type ReactNode, type RefObject } from "react";
import { classNames } from "../class-names.ts";
import { useFieldControl } from "../components/field.tsx";
import { Icon } from "../components/icon.tsx";

export interface ComboboxGroupOf<Item> {
  items: readonly Item[];
}

export interface ComboboxProps<Item, Multiple extends boolean | undefined = false> {
  /** All there is to choose from: texts, objects with `label` and `value`, or anything with `itemToStringLabel`. */
  items: readonly Item[] | readonly ComboboxGroupOf<Item>[];
  /** The chosen item, or a list of them with `multiple`. */
  value?: Multiple extends true ? Item[] : Item | null;
  defaultValue?: Multiple extends true ? Item[] : Item | null;
  /** Called with the item itself, or the list of them, not an event. */
  onValueChange?(value: Multiple extends true ? Item[] : Item | null): void;
  multiple?: Multiple;
  /** An item's text, which is also what the search looks in. */
  itemToStringLabel?(item: Item): string;
  /** An item as a form sends it. */
  itemToStringValue?(item: Item): string;
  /** Whether two are the same one. Needed when `value` is not an object out of `items`. */
  isItemEqualToValue?(item: Item, value: Item): boolean;
  /** Whether an item fits the search. `null` when the page searches itself, and `items` is what it found. */
  filter?: null | ((item: Item, search: string, itemToString?: (item: Item) => string) => boolean);
  inputValue?: string;
  onInputValueChange?(search: string): void;
  open?: boolean;
  onOpenChange?(open: boolean): void;
  /** Highlight the first that fits, for Enter to choose it. */
  autoHighlight?: boolean;
  name?: string;
  disabled?: boolean;
  required?: boolean;
  children?: ReactNode;
}

/** `<Combobox items={cities} value={city} onValueChange={setCity}>` around the input and what opens from it. */
export function Combobox<Item, Multiple extends boolean | undefined = false>({ autoHighlight = true, ...props }: ComboboxProps<Item, Multiple>): ReactElement {
  return <Base.Root autoHighlight={autoHighlight} {...(props as Base.Root.Props<Item, Multiple>)} />;
}

export interface ComboboxInputProps extends Omit<ComponentProps<"input">, "value" | "defaultValue" | "onChange" | "size" | "children"> {
  /** The arrow that opens the list. */
  showTrigger?: boolean;
  /** A button that takes the choice back. */
  showClear?: boolean;
  size?: "default" | "sm";
  /** What goes before the text, such as an icon. */
  children?: ReactNode;
}

/** The text field. In a `<Field>` it gets the label and the error. */
export function ComboboxInput({ className, showTrigger = true, showClear = false, size, children, ...props }: ComboboxInputProps) {
  return (
    <Base.InputGroup className={classNames("fl-input fl-combobox", size === "sm" && "fl-input-sm", className)}>
      {children}
      <Base.Input {...props} {...useFieldControl(props)} className="fl-combobox-input" />
      {showClear ? (
        <Base.Clear className="fl-combobox-button" aria-label="Clear">
          <Icon name="close" size={14} />
        </Base.Clear>
      ) : null}
      {showTrigger ? (
        <Base.Trigger className="fl-combobox-button" aria-label="Show all" disabled={props.disabled}>
          <Icon name="chevron" size={14} />
        </Base.Trigger>
      ) : null}
    </Base.InputGroup>
  );
}

export interface ComboboxContentProps extends ComponentProps<"div"> {
  side?: "top" | "bottom";
  align?: "start" | "center" | "end";
  /** What it opens beside, when that is not the input: `useComboboxAnchor()`, on the chips. */
  anchor?: RefObject<HTMLElement | null>;
}

/** What opens. */
export function ComboboxContent({ className, side = "bottom", align = "start", anchor, ...props }: ComboboxContentProps) {
  return (
    <Base.Portal>
      <Base.Positioner className="fl-positioner" side={side} align={align} anchor={anchor} sideOffset={6} collisionPadding={8}>
        <Base.Popup {...props} className={classNames("fl-popup fl-menu fl-combobox-popup", className)} />
      </Base.Positioner>
    </Base.Portal>
  );
}

export interface ComboboxListProps<Item> extends Omit<ComponentProps<"div">, "children"> {
  /** Called for each item that fits: `{(city) => <ComboboxItem key={city} value={city}>{city}</ComboboxItem>}`. */
  children: ReactNode | ((item: Item, index: number) => ReactNode);
}

export function ComboboxList<Item = any>({ className, ...props }: ComboboxListProps<Item>) {
  return <Base.List {...props} className={className} />;
}

export interface ComboboxItemProps extends Omit<ComponentProps<"div">, "value"> {
  /** The item, out of `items`. */
  value: unknown;
  disabled?: boolean;
}

export function ComboboxItem({ className, children, ...props }: ComboboxItemProps) {
  return (
    <Base.Item {...props} className={classNames("fl-menu-item", className)}>
      <span className="fl-menu-label">{children}</span>
      <Base.ItemIndicator className="fl-select-check">
        <Icon name="check" size={14} />
      </Base.ItemIndicator>
    </Base.Item>
  );
}

/** Shown when nothing fits the search. */
export function ComboboxEmpty({ className, ...props }: ComponentProps<"div">) {
  return <Base.Empty {...props} className={classNames("fl-combobox-empty", className)} />;
}

export interface ComboboxGroupProps<Item> extends ComponentProps<"div"> {
  items?: readonly Item[];
}

/** One of the groups in `items`, with a `<ComboboxLabel>` and a `<ComboboxCollection>`. */
export function ComboboxGroup<Item = any>({ className, ...props }: ComboboxGroupProps<Item>) {
  return <Base.Group {...props} className={className} />;
}

export function ComboboxLabel({ className, ...props }: ComponentProps<"div">) {
  return <Base.GroupLabel {...props} className={classNames("fl-menu-heading", className)} />;
}

/** The items of the group it is in that fit. */
export function ComboboxCollection<Item = any>({ children }: { children: (item: Item, index: number) => ReactNode }) {
  return <Base.Collection>{children}</Base.Collection>;
}

export function ComboboxSeparator({ className, ...props }: ComponentProps<"div">) {
  return <Base.Separator {...props} className={classNames("fl-menu-separator", className)} />;
}

/** What is chosen, for a function to show: `{(cities) => cities.map(…)}`. */
export function ComboboxValue<Value = any>({ children }: { children?: ReactNode | ((value: Value) => ReactNode) }) {
  return <Base.Value>{children}</Base.Value>;
}

/** With `multiple`, the field that holds a chip for each choice and the `<ComboboxChipsInput>`. */
export function ComboboxChips({ className, ...props }: ComponentProps<"div">) {
  return <Base.Chips {...props} className={classNames("fl-input fl-combobox-chips", className)} />;
}

export interface ComboboxChipProps extends ComponentProps<"div"> {
  /** The button that takes this choice back. */
  showRemove?: boolean;
}

export function ComboboxChip({ className, children, showRemove = true, ...props }: ComboboxChipProps) {
  return (
    <Base.Chip {...props} className={classNames("fl-badge fl-combobox-chip", className)}>
      {children}
      {showRemove ? (
        <Base.ChipRemove className="fl-combobox-button" aria-label="Remove">
          <Icon name="close" size={12} />
        </Base.ChipRemove>
      ) : null}
    </Base.Chip>
  );
}

export function ComboboxChipsInput({ className, ...props }: Omit<ComponentProps<"input">, "value" | "defaultValue" | "onChange">) {
  return <Base.Input {...props} {...useFieldControl(props)} className={classNames("fl-combobox-input", className)} />;
}

/** For the list to open beside all chips: `<ComboboxChips ref={anchor}>` and `<ComboboxContent anchor={anchor}>`. */
export function useComboboxAnchor(): RefObject<HTMLDivElement | null> {
  return useRef<HTMLDivElement | null>(null);
}
