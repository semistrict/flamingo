import { Checkbox as Base } from "@base-ui/react/checkbox";
import { Icon } from "./icon.tsx";
import { ToggleLabel, useToggleControl, type ToggleProps } from "./toggle.tsx";

export type CheckboxProps = ToggleProps;

/** Something to tick, in a list or a form. */
export function Checkbox({ checked, onChange, children, className, ...props }: CheckboxProps) {
  const control = useToggleControl({ ...props, children });
  return (
    <ToggleLabel
      className={className}
      disabled={props.disabled}
      control={
        <Base.Root {...props} {...control} checked={checked} onCheckedChange={(next) => onChange(next)} className="fl-checkbox">
          <Base.Indicator className="fl-checkbox-mark">
            <Icon name="check" size={12} />
          </Base.Indicator>
        </Base.Root>
      }
    >
      {children}
    </ToggleLabel>
  );
}
