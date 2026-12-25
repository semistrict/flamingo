import { createContext, use, useCallback, useId, useLayoutEffect, useMemo, useState, type ComponentProps, type ReactNode } from "react";
import { classNames } from "../class-names.ts";
import { Label } from "./label.tsx";
import { reportMisnamed } from "./misnamed.ts";
import { part } from "./part.tsx";
import { Separator } from "./separator.tsx";

export interface FieldProps extends ComponentProps<"div"> {
  /** `horizontal` puts the label beside the control, as for a checkbox or a switch, and `responsive` where there is room. */
  orientation?: "vertical" | "horizontal" | "responsive";
}

type Kind = "label" | "description" | "error";

/** The ids of the parts that are there. */
type PartIds = Readonly<Partial<Record<Kind, string>>>;

interface FieldParts {
  id: string;
  ids: PartIds;
  /** A part is there, until the returned function is called. */
  add(kind: Kind, id: string): () => void;
}

const FieldContext = createContext<FieldParts | null>(null);

/**
 * A control with its label, and a description or an error:
 * `<Field><FieldLabel>Title</FieldLabel><Input name="title" /><FieldError>{problem}</FieldError></Field>`.
 * They belong together without `id` and `htmlFor`, and an error marks the control as invalid.
 */
export function Field({ orientation = "vertical", className, ...props }: FieldProps) {
  reportMisnamed("Field", props, { label: "<FieldLabel> in it", hint: "<FieldDescription> in it", error: "<FieldError> in it" });
  const id = useId();
  const [ids, setIds] = useState<PartIds>({});
  const add = useCallback((kind: Kind, partId: string) => {
    setIds((ids) => ({ ...ids, [kind]: partId }));
    return () => setIds((ids) => ({ ...ids, [kind]: undefined }));
  }, []);
  const parts = useMemo<FieldParts>(() => ({ id, ids, add }), [id, ids, add]);
  return (
    <FieldContext value={parts}>
      <div role="group" {...props} className={classNames("fl-field", orientation !== "vertical" && `fl-field-${orientation}`, className)} />
    </FieldContext>
  );
}

/** Tells the field that one of its parts is there, and gives that its id. */
function useFieldPart(kind: Kind, own: string | undefined, there = true): string | undefined {
  const field = use(FieldContext);
  const id = own ?? (field ? `${field.id}${kind}` : undefined);
  const add = field?.add;
  useLayoutEffect(() => (there && id ? add?.(kind, id) : undefined), [add, kind, id, there]);
  return id;
}

export function FieldLabel({ id, htmlFor, className, ...props }: ComponentProps<"label">) {
  const field = use(FieldContext);
  return <Label {...props} id={useFieldPart("label", id)} htmlFor={htmlFor ?? (field ? `${field.id}control` : undefined)} className={classNames("fl-field-label", className)} />;
}

export function FieldDescription({ id, className, ...props }: ComponentProps<"p">) {
  return <p {...props} id={useFieldPart("description", id)} className={classNames("fl-field-hint", className)} />;
}

export interface FieldErrorProps extends ComponentProps<"div"> {
  /** What a form library or a schema found, in place of children. */
  errors?: readonly ({ message?: string } | undefined)[];
}

/** What is wrong with the value. Without anything in it, it is not there: `<FieldError>{problem}</FieldError>`. */
export function FieldError({ id, errors, className, children, ...props }: FieldErrorProps) {
  const messages = [...new Set(errors?.map((error) => error?.message).filter(Boolean))];
  const content: ReactNode = isThere(children) ? children : messages.length > 1 ? <ul>{messages.map((message) => <li key={message}>{message}</li>)}</ul> : messages[0];
  const partId = useFieldPart("error", id, isThere(content));
  if (!isThere(content)) return null;
  return (
    <div role="alert" {...props} id={partId} className={classNames("fl-field-error", className)}>
      {content}
    </div>
  );
}

const isThere = (content: ReactNode) => content != null && content !== false && content !== "";

/** Beside a checkbox or switch: its label, and a description below that. */
export const FieldContent = part("FieldContent", "div", "fl-field-content");
/** As a label looks, for what is not one control. */
export const FieldTitle = part("FieldTitle", "div", "fl-label fl-field-label");
/** Fields below each other. */
export const FieldGroup = part("FieldGroup", "div", "fl-field-group");
/** Fields that belong together, with a `FieldLegend`. */
export const FieldSet = part("FieldSet", "fieldset", "fl-field-set");

export interface FieldLegendProps extends ComponentProps<"legend"> {
  /** `label` is as small as a label. */
  variant?: "legend" | "label";
}

export function FieldLegend({ variant = "legend", className, ...props }: FieldLegendProps) {
  return <legend {...props} className={classNames("fl-field-legend", variant === "label" && "fl-label", className)} />;
}

/** A line between fields, with words on it if there are any: "or". */
export function FieldSeparator({ className, children, ...props }: ComponentProps<"div">) {
  return (
    <div {...props} className={classNames("fl-field-separator", className)}>
      <Separator />
      {children != null ? <span>{children}</span> : null}
      {children != null ? <Separator /> : null}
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
  const { label, description, error } = field.ids;
  return {
    id: props.id ?? `${field.id}control`,
    "aria-labelledby": props["aria-labelledby"] ?? (props["aria-label"] ? undefined : label),
    "aria-describedby": classNames(props["aria-describedby"], description, error) || undefined,
    "aria-invalid": props["aria-invalid"] ?? (error ? true : undefined),
  };
}
