import { Switch as Base } from "@base-ui/react/switch";
import { classNames } from "../class-names.ts";
import { useFieldControl } from "./field.tsx";
import { reportMisnamed } from "./misnamed.ts";
import type { ToggleProps } from "./toggle.ts";

export type SwitchProps = ToggleProps;

/** Something that is on or off, and changes at once. Its words go beside it: `<Label><Switch checked={on} onCheckedChange={setOn} /> Loud</Label>`. */
export function Switch({ onCheckedChange, className, ...props }: SwitchProps) {
  reportMisnamed("Switch", props, { onChange: "onCheckedChange={(checked) => …}", children: "<Label><Switch /> Loud</Label>" });
  return (
    <Base.Root {...props} {...useFieldControl(props)} onCheckedChange={(checked) => onCheckedChange?.(checked)} className={classNames("fl-switch", className)}>
      <Base.Thumb className="fl-switch-thumb" />
    </Base.Root>
  );
}
