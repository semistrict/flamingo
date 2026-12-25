import { Placeholder } from "@tiptap/extensions";
import { Slice, type Node } from "@tiptap/pm/model";
import { EditorContent, useEditor, type Editor } from "@tiptap/react";
import { useEffect, useRef, type ReactNode } from "react";
import type { ControlProps } from "../components/field.tsx";
import { EXTENSIONS } from "./extensions.ts";
import { fromMarkdown } from "./from-markdown.ts";
import { toMarkdown } from "./to-markdown.ts";

export interface RichTextProps {
  value: string;
  onChange(value: string): void;
  placeholder?: string;
  disabled?: boolean;
  autoFocus?: boolean;
  control: ControlProps;
  /** Around the text, given the editor for its buttons. */
  children(editor: Editor, text: ReactNode): ReactNode;
}

/** Of an app that never tells back what it was told, no more than so many texts are remembered. */
const KEPT_TOLD = 100;

/** Markdown, edited as it looks. */
export function RichText({ value, onChange, placeholder = "", disabled = false, autoFocus = false, control, children }: RichTextProps) {
  /** The Markdown of what is in the editor: only another is put into it. */
  const known = useRef(value);
  const told = useRef<string[]>([]);
  const editor = useEditor({
    extensions: [...EXTENSIONS, Placeholder.configure({ placeholder })],
    content: fromMarkdown(value).toJSON(),
    editable: !disabled,
    autofocus: autoFocus ? "end" : false,
    // Its styles are in ui.css.
    injectCSS: false,
    shouldRerenderOnTransaction: false,
    editorProps: {
      attributes: attributesOf({ ...control, role: "textbox", "aria-multiline": true, "aria-disabled": disabled || undefined, class: "fl-prose fl-editor-text" }),
      // As it is with ⇧⌘V, and otherwise as Markdown. An editor takes only nodes of its own schema.
      clipboardTextParser: (text, { doc }, isPlain) => (isPlain ? undefined! : Slice.maxOpen(fromMarkdown(text, doc.type.schema).content)),
      clipboardTextSerializer: ({ content }, { state }) => {
        const [only, more] = content.content as readonly (Node | undefined)[];
        return only?.isTextblock && !more ? only.textContent : toMarkdown(state.schema.topNodeType.create(null, content));
      },
    },
    onUpdate({ editor }) {
      const text = toMarkdown(editor.state.doc);
      if (text === known.current) return;
      known.current = text;
      told.current = [...told.current, text].slice(-KEPT_TOLD);
      onChange(text);
    },
  });

  // Tiptap leaves out this one when its options change.
  useEffect(() => {
    if (editor.options.editable === disabled) editor.setEditable(!disabled, false);
  });

  useEffect(() => {
    // Rendered late, it may be what was written a moment ago: putting that back would undo what was written since.
    const caughtUp = value === known.current;
    const late = !caughtUp && told.current.includes(value);
    told.current = late ? told.current.slice(told.current.indexOf(value) + 1) : [];
    if (caughtUp || late) return;
    known.current = value;
    const { from, to } = editor.state.selection;
    editor.chain().setContent(fromMarkdown(value).toJSON(), { emitUpdate: false }).setTextSelection({ from, to }).run();
  }, [editor, value]);

  // A label puts the cursor into the browser's own controls only.
  const labelId = control["aria-labelledby"];
  useEffect(() => {
    const label = labelId ? document.getElementById(labelId) : null;
    // Not Tiptap's command, which waits for the next frame: what is typed until then would be lost.
    const focus = () => editor.view.focus();
    label?.addEventListener("click", focus);
    return () => label?.removeEventListener("click", focus);
  }, [editor, labelId]);

  return children(editor, <EditorContent editor={editor} />);
}

function attributesOf(attributes: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(Object.entries(attributes).flatMap(([name, value]) => (value == null ? [] : [[name, String(value)]])));
}
