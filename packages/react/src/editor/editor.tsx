import { useMemo, useState } from "react";
import { classNames } from "../class-names.ts";
import { useFieldControl } from "../components/field.tsx";
import { canEdit } from "./from-markdown.ts";
import { RichText } from "./rich-text.tsx";
import { FormatButtons, Toolbar, ToolbarButton } from "./toolbar.tsx";

export interface EditorProps {
  /** The text, as Markdown, which is also how to store it. `<Markdown>` shows it. */
  value: string | null | undefined;
  /** Called with the Markdown, not an event. */
  onChange(value: string): void;
  /** Called when the viewer leaves the field, not when they go to one of its buttons. */
  onBlur?(): void;
  placeholder?: string;
  disabled?: boolean;
  autoFocus?: boolean;
  /** Its name in a form. */
  name?: string;
  id?: string;
  className?: string;
  "aria-label"?: string;
}

/** A field for text with headings, lists, links and code, edited as it looks and stored as Markdown. */
export function Editor({ value, onChange, onBlur, className, name, placeholder, disabled = false, autoFocus, ...props }: EditorProps) {
  const text = value ?? "";
  const control = { ...useFieldControl(props), "aria-label": props["aria-label"] };
  const [source, setSource] = useState(false);
  // What was written as formatted text can be edited as that, whatever it is on the way.
  const [written, setWritten] = useState<string>();
  const formatted = useMemo(() => text === written || canEdit(text), [text, written]);
  // It stays so until someone changes it back: not while they type.
  if (!formatted && !source) setSource(true);

  const write = (next: string) => {
    setWritten(next);
    onChange(next);
  };

  const toggle = (
    <ToolbarButton label={source ? "Back to formatted text" : "Edit as Markdown"} aria-pressed={source} disabled={!formatted} onClick={() => setSource(!source)} className="fl-editor-source-button">
      Markdown
    </ToolbarButton>
  );

  return (
    <div
      className={classNames("fl-editor", className)}
      data-disabled={disabled ? "" : undefined}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) onBlur?.();
      }}
    >
      {source ? (
        <>
          <Toolbar>
            {formatted ? null : <span className="fl-editor-note">Has parts that can be edited only as Markdown</span>}
            {toggle}
          </Toolbar>
          <textarea
            {...control}
            value={text}
            onChange={(event) => onChange(event.target.value)}
            placeholder={placeholder}
            disabled={disabled}
            autoFocus={autoFocus}
            spellCheck={false}
            className="fl-editor-text fl-editor-source"
          />
        </>
      ) : (
        <RichText value={text} onChange={write} placeholder={placeholder} disabled={disabled} autoFocus={autoFocus} control={control}>
          {(editor, content) => (
            <>
              <Toolbar>
                <FormatButtons editor={editor} disabled={disabled} />
                {toggle}
              </Toolbar>
              {content}
            </>
          )}
        </RichText>
      )}
      {name ? <input type="hidden" name={name} value={text} disabled={disabled} /> : null}
    </div>
  );
}
