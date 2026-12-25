import { Tabs as Base } from "@base-ui/react/tabs";
import type { ReactNode } from "react";
import { authorError } from "../author-error.ts";
import { classNames } from "../class-names.ts";

export interface Tab<V extends string> {
  value: V;
  label: ReactNode;
  /** Shown below the tabs while this one is chosen. Leave it out to show something of your own by `value`. */
  content?: ReactNode;
  disabled?: boolean;
}

export interface TabsProps<V extends string> {
  tabs: readonly Tab<V>[];
  /** The chosen one. Without `value`, the tabs keep it themselves and start with the first. */
  value?: V;
  /** Called with the tab's value, not an event. */
  onChange?(value: NoInfer<V>): void;
  /** What they choose between, read aloud. */
  "aria-label"?: string;
  className?: string;
}

export function Tabs<V extends string>({ tabs, value, onChange, className, ...props }: TabsProps<V>) {
  if (!Array.isArray(tabs)) {
    throw authorError('<Tabs> needs tabs, a list such as [{ value: "open", label: "Open", content: <OpenTasks /> }].');
  }
  return (
    <Base.Root
      value={value}
      defaultValue={value === undefined ? tabs[0]?.value : undefined}
      onValueChange={(next) => onChange?.(next as V)}
      className={classNames("fl-tabs", className)}
    >
      <Base.List className="fl-tab-list" activateOnFocus aria-label={props["aria-label"]}>
        {tabs.map((tab) => (
          <Base.Tab key={tab.value} value={tab.value} disabled={tab.disabled} className="fl-tab">
            {tab.label}
          </Base.Tab>
        ))}
      </Base.List>
      {tabs.map((tab) =>
        tab.content === undefined ? null : (
          <Base.Panel key={tab.value} value={tab.value} className="fl-tab-panel">
            {tab.content}
          </Base.Panel>
        ),
      )}
    </Base.Root>
  );
}
