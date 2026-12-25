import { useState, type ComponentProps, type KeyboardEvent, type ReactNode } from "react";
import { classNames } from "../class-names.ts";
import { Button } from "../components/button.tsx";
import { RelativeTime, type RelativeTimeProps } from "../components/relative-time.tsx";
import { Textarea } from "../components/textarea.tsx";
import { useAction } from "../hooks/use-action.ts";
import { Markdown } from "../rich/markdown.tsx";
import type { Someone } from "./someone.ts";
import { User } from "./user.tsx";

export interface CommentProps extends ComponentProps<"article"> {
  /** Who wrote it, as `<User of>` takes it: `data.author`, `record.ownerId`. */
  by: Someone | null | undefined;
  /** When: `record.createdAt`. */
  at?: RelativeTimeProps["at"];
  /** Beside the name: a badge, such as "Answer". */
  note?: ReactNode;
  /** At the right: a menu, a button to delete it. */
  action?: ReactNode;
}

/** What someone said, and when: `<Comment by={data.author} at={createdAt}>{data.body}</Comment>`. A text is shown as Markdown. */
export function Comment({ by, at, note, action, className, children, ...props }: CommentProps) {
  return (
    <article {...props} className={classNames("fl-comment", className)}>
      <header className="fl-comment-header">
        <User of={by} none="Someone" />
        {note}
        <RelativeTime at={at} />
        {action == null ? null : <div className="fl-comment-action">{action}</div>}
      </header>
      {typeof children === "string" ? <Markdown breaks>{children}</Markdown> : children}
    </article>
  );
}

export interface CommentFormProps extends Omit<ComponentProps<"form">, "onSubmit" | "children"> {
  /** Send it. The text stays in the field if that fails, and a toast says why. */
  onSend(text: string): unknown;
  placeholder?: string;
  /** What the button says. */
  send?: string;
  /** What the field is for, for screen readers. */
  "aria-label"?: string;
  /** Room for so many lines. It grows with the text. */
  rows?: number;
  disabled?: boolean;
}

/** Where to write a comment: `<CommentForm onSend={(body) => comments.create({ body, author: { $user: "caller" } })} />`. */
export function CommentForm({ onSend, placeholder = "Write a comment…", send = "Comment", "aria-label": label = "Comment", rows = 2, disabled, className, ...props }: CommentFormProps) {
  const [text, setText] = useState("");
  const sending = useAction(async () => {
    await onSend(text.trim());
    // What was written meanwhile stays.
    setText((now) => (now === text ? "" : now));
  });
  const cannot = disabled || sending.pending || !text.trim();
  const sendByKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey)) return;
    event.preventDefault();
    event.currentTarget.form!.requestSubmit();
  };
  return (
    <form
      {...props}
      className={classNames("fl-comment-form", className)}
      onSubmit={(event) => {
        event.preventDefault();
        if (!cannot) void sending.run();
      }}
    >
      <Textarea aria-label={label} placeholder={placeholder} rows={rows} disabled={disabled} value={text} onChange={(event) => setText(event.target.value)} onKeyDown={sendByKey} />
      <Button size="sm" disabled={cannot} title="⌘ or Ctrl, and Enter">
        {send}
      </Button>
    </form>
  );
}
