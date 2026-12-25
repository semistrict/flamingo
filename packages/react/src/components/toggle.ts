import type { CSSProperties } from "react";
import type { ControlProps } from "./field.tsx";

/** What `<Switch>` and `<Checkbox>` have in common. */
export interface ToggleProps extends ControlProps {
  checked?: boolean;
  defaultChecked?: boolean;
  /** Called with whether it is on now, not an event. */
  onCheckedChange?(checked: boolean): void;
  disabled?: boolean;
  required?: boolean;
  /** Its name in a form. */
  name?: string;
  value?: string;
  className?: string;
  style?: CSSProperties;
}
