import { Checkbox as Base } from "@base-ui/react/checkbox";
import { classNames } from "../class-names.ts";
import { useFieldControl } from "./field.tsx";
import { Icon } from "./icon.tsx";
import { reportMisnamed } from "./misnamed.ts";
import type { ToggleProps } from "./toggle.ts";

export type CheckboxProps = ToggleProps;

/** Something to tick, in a list or a form. Its words go beside it: `<Label><Checkbox checked={done} onCheckedChange={setDone} /> Done</Label>`. */
export function Checkbox({ onCheckedChange, className, ...props }: CheckboxProps) {
  reportMisnamed("Checkbox", props, { onChange: "onCheckedChange={(checked) => …}", children: "<Label><Checkbox /> Done</Label>" });
  return (
    <Base.Root {...props} {...useFieldControl(props)} onCheckedChange={(checked) => onCheckedChange?.(checked)} className={classNames("fl-checkbox", className)}>
      <Base.Indicator className="fl-checkbox-mark">
        <Icon name="check" size={12} />
      </Base.Indicator>
    </Base.Root>
  );
}
