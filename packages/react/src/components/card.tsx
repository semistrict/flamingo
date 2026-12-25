import type { ComponentProps, ReactNode } from "react";
import { classNames } from "../class-names.ts";

export interface CardProps extends Omit<ComponentProps<"div">, "title"> {
  title?: ReactNode;
  description?: ReactNode;
  /** To the right of the title: buttons, a menu. */
  actions?: ReactNode;
  /** Below the content, to the right. */
  footer?: ReactNode;
}

export function Card({ title, description, actions, footer, className, children, ...props }: CardProps) {
  const header = title != null || description != null || actions != null;
  const sections = header || footer != null;
  return (
    <div {...props} className={classNames("fl-card", className)}>
      {header ? (
        <div className="fl-card-header">
          <div className="fl-card-heading">
            {title != null ? <h2 className="fl-card-title">{title}</h2> : null}
            {description != null ? <p className="fl-card-description">{description}</p> : null}
          </div>
          {actions != null ? <div className="fl-row fl-row-sm fl-card-actions">{actions}</div> : null}
        </div>
      ) : null}
      {sections && children != null && children !== false ? <div className="fl-card-body">{children}</div> : null}
      {sections ? null : children}
      {footer != null ? <div className="fl-card-footer">{footer}</div> : null}
    </div>
  );
}
