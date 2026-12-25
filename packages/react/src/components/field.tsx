import { createContext, use, useId, type ComponentProps, type ReactNode } from "react";
import { classNames } from "../class-names.ts";

export interface FieldProps extends ComponentProps<"div"> {
  label: ReactNode;
  hint?: ReactNode;
  /** What is wrong with the value. Shown in place of the hint, and marks the control as invalid. */
  error?: ReactNode;
}

interface FieldParts {
  controlId: string;
  labelId: string;
  messageId: string | undefined;
  invalid: boolean;
}

const FieldContext = createContext<FieldParts | null>(null);

/** A label for one control, with a hint or an error: `<Field label="Title"><Input name="title" /></Field>`. */
export function Field({ label, hint, error, className, children, ...props }: FieldProps) {
  const id = useId();
  const failed = error != null && error !== false && error !== "";
  const message = failed ? error : hint;
  const messageId = message != null && message !== false ? `${id}message` : undefined;
  const parts: FieldParts = { controlId: `${id}control`, labelId: `${id}label`, messageId, invalid: failed };
  return (
    <div {...props} className={classNames("fl-field", className)}>
      <label className="fl-label" id={parts.labelId} htmlFor={parts.controlId}>
        {label}
      </label>
      <FieldContext value={parts}>{children}</FieldContext>
      {messageId ? (
        <span className={failed ? "fl-field-error" : "fl-field-hint"} id={messageId} role={failed ? "alert" : undefined}>
          {message}
        </span>
      ) : null}
    </div>
  );
}

export interface ControlProps {
  id?: string;
  "aria-label"?: string;
  "aria-labelledby"?: string;
  "aria-describedby"?: string;
  "aria-invalid"?: ComponentProps<"input">["aria-invalid"];
}

/** What ties a control to the field it is in. What the control's own `props` say comes first. */
export function useFieldControl(props: ControlProps): ControlProps {
  const field = use(FieldContext);
  if (!field) return {};
  return {
    id: props.id ?? field.controlId,
    "aria-labelledby": props["aria-labelledby"] ?? (props["aria-label"] ? undefined : field.labelId),
    "aria-describedby": classNames(props["aria-describedby"], field.messageId) || undefined,
    "aria-invalid": props["aria-invalid"] ?? (field.invalid || undefined),
  };
}
