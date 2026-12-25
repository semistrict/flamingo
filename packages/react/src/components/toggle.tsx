import type { ReactNode } from "react";
import { classNames } from "../class-names.ts";
import { useFieldControl, type ControlProps } from "./field.tsx";

export interface ToggleProps {
  checked: boolean;
  /** Called with whether it is on now, not an event. */
  onChange(checked: boolean): void;
  /** The text beside it. Clicking that switches it, too. */
  children?: ReactNode;
  disabled?: boolean;
  /** Its name in a form. */
  name?: string;
  id?: string;
  "aria-label"?: string;
  className?: string;
}

/** What ties a switch or checkbox to the field it is in. One with a text of its own is named by that: a field may hold several. */
export function useToggleControl({ children, ...props }: ControlProps & { children?: ReactNode }): ControlProps {
  const control = useFieldControl(props);
  return children == null ? control : { ...control, id: props.id, "aria-labelledby": undefined };
}

/** A switch or checkbox, and the text beside it. */
export function ToggleLabel({ control, disabled, className, children }: Pick<ToggleProps, "disabled" | "className" | "children"> & { control: ReactNode }) {
  const props = { className: classNames("fl-toggle", className), "data-disabled": disabled ? "" : undefined };
  if (children == null) return <span {...props}>{control}</span>;
  return (
    <label {...props}>
      {control}
      <span>{children}</span>
    </label>
  );
}
