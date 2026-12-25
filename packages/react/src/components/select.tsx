import { Select as Base } from "@base-ui/react/select";
import type { ComponentProps, ReactNode } from "react";
import { authorError } from "../author-error.ts";
import { classNames } from "../class-names.ts";
import { useFieldControl } from "./field.tsx";
import { Icon } from "./icon.tsx";

export interface SelectOption<V> {
  value: V;
  label: ReactNode;
  disabled?: boolean;
}

export interface SelectProps<V> extends Omit<ComponentProps<"button">, "value" | "defaultValue" | "onChange" | "children" | "type"> {
  /** The value of the chosen option. With `null`, unless an option has it, the placeholder shows. */
  value: V | null;
  /** Called with the value itself, not an event. */
  onChange(value: NoInfer<V>): void;
  options: readonly SelectOption<V>[];
  placeholder?: string;
  size?: "sm" | "md";
}

/** One of a list of options. The arrow keys, and typing the start of a label, choose. */
export function Select<V extends string | number | boolean | null>({
  value,
  onChange,
  options,
  placeholder = "Choose…",
  size = "md",
  name,
  disabled,
  className,
  ...props
}: SelectProps<V>) {
  if (!Array.isArray(options)) {
    throw authorError('<Select> needs options, a list such as [{ value: "open", label: "Open" }].');
  }
  // Base UI takes "" and null for nothing chosen. Here they may be an option: "Any", "No project".
  const chosen = options.find((option) => option.value === value);
  return (
    <Base.Root
      value={value}
      onValueChange={(next) => onChange(next as V)}
      items={options as readonly { value: V; label: ReactNode }[]}
      name={name}
      disabled={disabled}
      modal={false}
    >
      <Base.Trigger
        {...props}
        {...useFieldControl(props)}
        data-placeholder={chosen ? undefined : ""}
        className={classNames("fl-select-trigger", size === "sm" && "fl-select-trigger-sm", className)}
      >
        <Base.Value className="fl-select-value">{chosen ? chosen.label : placeholder}</Base.Value>
        <Base.Icon className="fl-select-chevron">
          <Icon name="chevron" size={14} />
        </Base.Icon>
      </Base.Trigger>
      <Base.Portal>
        <Base.Positioner className="fl-positioner" sideOffset={6} align="start" alignItemWithTrigger={false} collisionPadding={8}>
          <Base.Popup className="fl-popup fl-menu fl-select-popup">
            <Base.List>
              {options.map((option) => (
                <Base.Item key={String(option.value)} value={option.value} disabled={option.disabled} className="fl-menu-item">
                  <Base.ItemText className="fl-menu-label">{option.label}</Base.ItemText>
                  <Base.ItemIndicator className="fl-select-check">
                    <Icon name="check" size={14} />
                  </Base.ItemIndicator>
                </Base.Item>
              ))}
            </Base.List>
            {options.length === 0 ? <div className="fl-menu-empty">No options</div> : null}
          </Base.Popup>
        </Base.Positioner>
      </Base.Portal>
    </Base.Root>
  );
}
