import type { ComponentProps, ReactNode } from "react";
import { classNames } from "../class-names.ts";

export interface StatProps extends ComponentProps<"div"> {
  label: ReactNode;
  value: ReactNode;
  /** Small, below the value: a change, a comparison, a badge. */
  delta?: ReactNode;
}

/** One number that matters, and what it is. */
export function Stat({ label, value, delta, className, children, ...props }: StatProps) {
  return (
    <div {...props} className={classNames("fl-kpi", className)}>
      <span className="fl-kpi-label">{label}</span>
      <span className="fl-kpi-value">{value}</span>
      {delta != null ? <span className="fl-kpi-delta">{delta}</span> : null}
      {children}
    </div>
  );
}
