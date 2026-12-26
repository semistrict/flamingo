// The small things several parts of the page are made of. Their corners stay square, whatever the theme.
import type { ComponentProps, FormEvent, KeyboardEvent, ReactNode } from "react";
import { Button, Input } from "flamingo/react";
import { Link } from "flamingo/router";
import type { TaskState } from "@/bindings/board";
import type { Search } from "@/lib/address";

/** A line of a list, which may be a link. */
export const ROW = "-mx-3 flex items-center gap-3 px-3 py-2 text-foreground transition-colors hover:bg-muted/45 max-md:flex-wrap";

/** A small label, which may be a link or a button. */
export const chip = (colors = "bg-muted/60 text-muted-foreground") =>
  `border border-border px-2 py-px text-xs/relaxed whitespace-nowrap transition [:is(a,button)]:cursor-pointer [:is(a,button)]:hover:border-foreground [:is(a,button)]:hover:text-foreground [button]:active:scale-95 aria-pressed:border-foreground aria-pressed:text-foreground ${colors}`;

const STATE_COLORS: Partial<Record<TaskState, string>> = {
  ready: "bg-info-surface text-foreground",
  claimed: "bg-warning-surface text-foreground",
  blocked: "bg-destructive-surface text-foreground",
  failed: "bg-destructive-surface text-foreground",
  completed: "bg-success-surface text-foreground",
};
export const stateChip = (state: TaskState) => chip(STATE_COLORS[state]);

export const StateChip = ({ state }: { state: TaskState }) => <span className={stateChip(state)}>{state}</span>;

/** A button that is an icon, its child. */
export const IconButton = ({ label, ...props }: { label: string } & Omit<ComponentProps<typeof Button>, "aria-label">) => (
  <Button type="button" variant="ghost" size="icon-sm" title={label} aria-label={label} {...props} />
);

export const LinkButton = ({ className = "", ...props }: ComponentProps<"button">) => (
  <button type="button" className={`cursor-pointer whitespace-nowrap hover:underline ${className}`} {...props} />
);

/** Opens the thread of message `id` beside what is shown. */
export const ThreadLink = ({ id, ...props }: { id: string; className?: string; children: ReactNode; "data-task"?: string }) => (
  <Link to="." search={(now: Search) => ({ ...now, thread: id })} {...props} />
);

export function Avatar({ name }: { name: string }) {
  return (
    <span className="grid size-7 flex-none place-items-center bg-muted text-xs font-semibold text-muted-foreground" aria-hidden="true">
      {(name[0] ?? "?").toUpperCase()}
    </span>
  );
}

/** How many are unread, if any are. */
export function Count({ of }: { of: number | undefined }) {
  if (!of) return null;
  return (
    <span className="min-w-5 animate-pop bg-foreground px-1.25 text-center text-xs font-semibold text-background" aria-label={`${of} unread`}>
      {of}
    </span>
  );
}

export interface LineFormProps {
  label: string;
  placeholder?: string;
  value?: string;
  /** What the button says. Without, there is Enter. */
  button?: string;
  /** Gives whether it worked: the form closes if so. */
  onSave(text: string): Promise<boolean>;
  onClose(): void;
  className?: string;
}

/** One line of text to give. */
export function LineForm({ label, placeholder, value, button, onSave, onClose, className = "mt-1.5" }: LineFormProps) {
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const text = String(new FormData(event.currentTarget).get("text"));
    if (await onSave(text.trim())) onClose();
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "Escape") return;
    event.stopPropagation();
    onClose();
  };
  return (
    <form className={`flex animate-fade flex-wrap items-center gap-2 ${className}`} onSubmit={submit} onKeyDown={onKeyDown}>
      <Input className="min-w-35 flex-1" size="sm" name="text" autoFocus aria-label={label} placeholder={placeholder} defaultValue={value} />
      {button && (
        <>
          <Button size="sm">{button}</Button>
          <Button size="sm" variant="ghost" type="button" onClick={onClose}>
            Cancel
          </Button>
        </>
      )}
    </form>
  );
}
