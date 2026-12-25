import { Switch as Base } from "@base-ui/react/switch";
import { ToggleLabel, useToggleControl, type ToggleProps } from "./toggle.tsx";

export type SwitchProps = ToggleProps;

/** Something that is on or off, and changes at once. */
export function Switch({ checked, onChange, children, className, ...props }: SwitchProps) {
  const control = useToggleControl({ ...props, children });
  return (
    <ToggleLabel
      className={className}
      disabled={props.disabled}
      control={
        <Base.Root {...props} {...control} checked={checked} onCheckedChange={(next) => onChange(next)} className="fl-switch">
          <Base.Thumb className="fl-switch-thumb" />
        </Base.Root>
      }
    >
      {children}
    </ToggleLabel>
  );
}
