import { Select as Base } from "@base-ui/react/select";
import { Children, createContext, isValidElement, use, useMemo, type ComponentProps, type ReactNode } from "react";
import { classNames } from "../class-names.ts";
import { useFieldControl } from "./field.tsx";
import { Icon } from "./icon.tsx";
import { reportMisnamed } from "./misnamed.ts";
import { placed, type OpenProps, type PopupProps } from "./popup.ts";

interface Choice {
  value: unknown;
  label: ReactNode;
}

const ChoicesContext = createContext<readonly Choice[]>([]);

export interface SelectProps<V> extends OpenProps {
  /** The value of the chosen item. With null, unless an item has it, the placeholder shows. */
  value?: V;
  defaultValue?: string | number | boolean | null;
  /** Called with the value itself, not an event. */
  onValueChange?(value: NoInfer<V>): void;
  /** What a value is called where it is chosen. Only needed where the page puts the items in a component of its own. */
  items?: readonly { value: NoInfer<V>; label: ReactNode }[];
  /** Its name in a form. */
  name?: string;
  disabled?: boolean;
  required?: boolean;
  children?: ReactNode;
}

/**
 * One of a few: a `SelectTrigger` with a `SelectValue` in it, and a `SelectContent` with a `SelectItem` for each.
 * The arrow keys, and typing the start of a label, choose. To find one of many by typing, there is `flamingo/combobox`.
 */
export function Select<V extends string | number | boolean | null = string>({ onValueChange, items, children, ...props }: SelectProps<V>) {
  reportMisnamed("Select", props, { onChange: "onValueChange={(value) => …}", options: "a <SelectItem value> for each option, in its <SelectContent>" });
  const choices = useMemo(() => items ?? choicesIn(children), [items, children]);
  // Left out, the select keeps the value itself. Given as undefined, nothing is chosen yet.
  const controlled = "value" in props ? { value: props.value ?? null } : {};
  return (
    <ChoicesContext value={choices}>
      <Base.Root {...props} {...controlled} onValueChange={(value) => onValueChange?.(value as V)} items={choices as { value: V; label: ReactNode }[]} modal={false}>
        {children}
      </Base.Root>
    </ChoicesContext>
  );
}

/** The items among the children, before the list was ever open: what is chosen shows by its label, not its value. */
function choicesIn(children: ReactNode): Choice[] {
  return Children.toArray(children).flatMap((child) => {
    if (!isValidElement<{ value?: unknown; children?: ReactNode }>(child)) return [];
    return child.type === SelectItem ? [{ value: child.props.value, label: child.props.children }] : choicesIn(child.props.children);
  });
}

export interface SelectTriggerProps extends Omit<ComponentProps<"button">, "value" | "type"> {
  size?: "sm" | "default";
}

/** The field, which opens the list. In a `<Field>` it gets the label and the error. */
export function SelectTrigger({ size = "default", className, children, ...props }: SelectTriggerProps) {
  return (
    // Base UI takes null for nothing chosen. Here it may be an item: "Anyone".
    <Base.Trigger {...props} {...useFieldControl(props)} data-placeholder={undefined} className={classNames("fl-select-trigger", size === "sm" && "fl-select-trigger-sm", className)}>
      {children}
      <Base.Icon className="fl-select-chevron">
        <Icon name="chevron" size={14} />
      </Base.Icon>
    </Base.Trigger>
  );
}

export interface SelectValueProps extends Omit<ComponentProps<"span">, "children"> {
  placeholder?: ReactNode;
  /** To show the value in another way than its item does. */
  children?: ReactNode | ((value: any) => ReactNode);
}

/** What is chosen, or the placeholder. */
export function SelectValue({ placeholder = "Choose…", className, children, ...props }: SelectValueProps) {
  const choices = use(ChoicesContext);
  const shown = (value: unknown) => {
    const choice = choices.find((choice) => choice.value === value);
    if (!choice && (value == null || value === "")) return <span className="fl-select-placeholder">{placeholder}</span>;
    if (typeof children === "function") return children(value);
    return children ?? (choice ? choice.label : String(value));
  };
  return (
    <Base.Value {...props} className={classNames("fl-select-value", className)}>
      {shown}
    </Base.Value>
  );
}

/** The list that opens. */
export function SelectContent({ align = "start", className, children, ...props }: PopupProps) {
  const [place, popup] = placed({ align, ...props });
  return (
    <Base.Portal>
      <Base.Positioner {...place} alignItemWithTrigger={false}>
        <Base.Popup {...popup} className={classNames("fl-popup fl-menu fl-select-popup", className)}>
          <Base.List>{children}</Base.List>
        </Base.Popup>
      </Base.Positioner>
    </Base.Portal>
  );
}

export interface SelectItemProps extends ComponentProps<"div"> {
  /** What `onValueChange` is called with: a text, a number, a boolean, or null for "none of them". */
  value: string | number | boolean | null;
  disabled?: boolean;
}

export function SelectItem({ className, children, ...props }: SelectItemProps) {
  return (
    <Base.Item {...props} className={classNames("fl-menu-item", className)}>
      <Base.ItemText className="fl-menu-label">{children}</Base.ItemText>
      <Base.ItemIndicator className="fl-select-check">
        <Icon name="check" size={14} />
      </Base.ItemIndicator>
    </Base.Item>
  );
}

/** Items that belong together, with a `SelectLabel`. */
export function SelectGroup(props: ComponentProps<"div">) {
  return <Base.Group {...props} />;
}

export function SelectLabel({ className, ...props }: ComponentProps<"div">) {
  return <Base.GroupLabel {...props} className={classNames("fl-menu-heading", className)} />;
}

export function SelectSeparator({ className, ...props }: ComponentProps<"div">) {
  return <Base.Separator {...props} className={classNames("fl-menu-separator", className)} />;
}
