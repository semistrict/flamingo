import { useState, type FormEvent } from "react";
import { Button, op, Row, Stack, Textarea, useAction, useLive, useSite, type LiveRecord } from "flamingo/react";
import { recordId, type Item } from "@/lib/github";

interface Note {
  text: string;
}

interface NoteEditorProps {
  item: Item;
  itemKey: string;
  /** The one that is there already. */
  note?: LiveRecord<Note>;
  onClose: () => void;
}

/** The note on a pull request or issue (`owner/name#12`), live from the `notes` collection. */
export const useNote = (itemKey: string) => useLive<Note>("notes", { limit: 100 }).byId.get(recordId(itemKey));

export function NoteEditor({ item, itemKey, note, onClose }: NoteEditorProps) {
  const { db } = useSite();
  const [text, setText] = useState(note?.data.text ?? "");

  const save = useAction(
    async () => {
      const notes = db.collection("notes");
      const id = recordId(itemKey);
      const content = { text: text.trim(), updatedAt: op.serverTimestamp() };
      if (note) await (content.text ? notes.update(id, content) : notes.delete(id));
      else if (content.text) await notes.create({ item: itemKey, title: item.title, url: item.html_url, ...content }, { id });
    },
    { success: "Note saved" },
  );
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (await save.run()) onClose();
  };

  return (
    <form onSubmit={submit} className="mt-2">
      <Stack gap="xs">
        <Textarea autoFocus aria-label="Note" placeholder="Private note (stored in this Flamingo database)…" value={text} onChange={(event) => setText(event.target.value)} />
        <Row gap="sm">
          <Button disabled={save.pending}>Save</Button>
          <Button variant="outline" type="button" onClick={onClose}>
            Cancel
          </Button>
        </Row>
      </Stack>
    </form>
  );
}
