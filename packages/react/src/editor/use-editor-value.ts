import { useEditorState, type Editor } from "@tiptap/react";

/**
 * What `read` finds in the editor, read again after each change of it.
 *
 * Always from the editor given here. On a slow page Tiptap replaces its first editor by another, and until
 * something is written it hands the old one to a selector, which says no to every command.
 */
export function useEditorValue<Value>(editor: Editor, read: (editor: Editor) => Value): Value {
  return useEditorState({ editor, selector: () => read(editor) });
}
