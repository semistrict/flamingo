import { useState } from "react";
import { Button, op, Row, Stack, Textarea, useAction, useLive, useSite } from "flamingo/react";
import { recordId } from "./github.js";

/** The note on a pull request or issue (`owner/name#12`), live from the `notes` collection. */
export const useNote = (itemKey) => useLive("notes", { limit: 100 }).byId.get(recordId(itemKey));

export function NoteEditor({ item, itemKey, note, onClose }) {
  const { db } = useSite();
  const [text, setText] = useState(note?.data.text ?? "");

  const save = useAction(
    () => {
      const notes = db.collection("notes");
      const id = recordId(itemKey);
      const content = { text: text.trim(), updatedAt: op.serverTimestamp() };
      if (note) return content.text ? notes.update(id, content) : notes.delete(id);
      if (content.text) return notes.create({ item: itemKey, title: item.title, url: item.html_url, ...content }, { id });
    },
    { success: "Note saved" },
  );
  const submit = async (event) => {
    event.preventDefault();
    if (await save.run()) onClose();
  };

  return (
    <form onSubmit={submit}>
      <Stack gap="xs">
        <Textarea autoFocus aria-label="Note" placeholder="Private note (stored in this Flamingo database)…" value={text} onChange={(event) => setText(event.target.value)} />
        <Row gap="sm">
          <Button variant="primary" disabled={save.pending}>
            Save
          </Button>
          <Button type="button" onClick={onClose}>
            Cancel
          </Button>
        </Row>
      </Stack>
    </form>
  );
}
