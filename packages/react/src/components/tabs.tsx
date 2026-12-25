import { Tabs as Base } from "@base-ui/react/tabs";
import type { ComponentProps } from "react";
import { classNames } from "../class-names.ts";
import { reportMisnamed } from "./misnamed.ts";

export interface TabsProps<V extends string> extends Omit<ComponentProps<"div">, "defaultValue" | "onChange"> {
  /** The chosen one. Without it the tabs keep it themselves, and start with `defaultValue`. */
  value?: V;
  defaultValue?: V;
  /** Called with the tab's value, not an event. */
  onValueChange?(value: NoInfer<V>): void;
  orientation?: "horizontal" | "vertical";
}

/** A `TabsList` with a `TabsTrigger` for each, and a `TabsContent` for each that shows something here. */
export function Tabs<V extends string = string>({ onValueChange, orientation = "horizontal", className, ...props }: TabsProps<V>) {
  reportMisnamed("Tabs", props, { onChange: "onValueChange={(value) => …}", tabs: "<TabsList><TabsTrigger value>…</TabsTrigger></TabsList><TabsContent value>…</TabsContent>" });
  return <Base.Root {...props} orientation={orientation} onValueChange={(value) => onValueChange?.(value as V)} className={classNames("fl-tabs", orientation === "vertical" && "fl-tabs-vertical", className)} />;
}

export interface TabsListProps extends ComponentProps<"div"> {
  /** `line` has a line under the chosen tab, in place of a box around them all. */
  variant?: "default" | "line";
}

/** The tabs to choose from. Say what they choose between in `aria-label`. */
export function TabsList({ variant = "default", className, ...props }: TabsListProps) {
  return <Base.List activateOnFocus {...props} className={classNames("fl-tab-list", variant === "line" && "fl-tab-list-line", className)} />;
}

export interface TabsTriggerProps extends Omit<ComponentProps<"button">, "value"> {
  value: string;
}

export function TabsTrigger({ className, ...props }: TabsTriggerProps) {
  return <Base.Tab {...props} className={classNames("fl-tab", className)} />;
}

export interface TabsContentProps extends ComponentProps<"div"> {
  value: string;
}

/** Shown while its tab is chosen. */
export function TabsContent({ className, ...props }: TabsContentProps) {
  return <Base.Panel {...props} className={classNames("fl-tab-panel", className)} />;
}
