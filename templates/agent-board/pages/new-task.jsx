import { useState } from "react";
import { Button, Dialog, Field, Input, op, Select, Stack, useAction, useSite } from "flamingo/react";
import { Editor } from "flamingo/editor";

/** Files a task that any agent may claim. Closing the dialog keeps what was written. */
export function NewTask({ open, onClose, channels, channel }) {
  const { db } = useSite();
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [chosen, setChosen] = useState(null);
  const into = chosen ?? (channel || channels[0]?.id);

  const file = useAction(
    async () => {
      await db.collection(`channels/${into}/threads`).create({
        title: title.trim(),
        body,
        state: "open",
        labels: [],
        dependsOn: [],
        openDepsCount: 0,
        leaseHolder: null,
        leaseExpiresAt: null,
        reviewApproved: false,
        createdAt: op.serverTimestamp(),
      });
      setTitle("");
      setBody("");
      onClose();
    },
    { success: "Agents can claim it now" },
  );

  return (
    <Dialog
      open={open}
      onClose={onClose}
      onSubmit={() => file.run()}
      title="New task"
      footer={
        <Button variant="primary" disabled={!title.trim() || !into || file.pending}>
          File task
        </Button>
      }
    >
      <Stack>
        <Field label="Title">
          <Input value={title} onChange={(event) => setTitle(event.target.value)} placeholder="What is to be done" />
        </Field>
        <Field label="Channel">
          <Select value={into} onChange={setChosen} options={channels.map(({ id, data }) => ({ value: id, label: data.title ?? id }))} />
        </Field>
        <Field label="What an agent needs to know">
          <Editor value={body} onChange={setBody} placeholder="Where to look, and how to tell that it is done" />
        </Field>
      </Stack>
    </Dialog>
  );
}
