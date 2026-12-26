import { useState, type FormEvent } from "react";
import {
  Button,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  FieldLabel,
  Input,
  op,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  useAction,
  useSite,
} from "flamingo/react";
import { Editor } from "flamingo/editor";
import type { Channel } from "@/lib/tasks";

interface NewTaskProps {
  open: boolean;
  onClose: () => void;
  channels: readonly Channel[];
  /** The one that is shown, if any. */
  channel?: string;
}

/** Files a task that any agent may claim. Closing the dialog keeps what was written. */
export function NewTask({ open, onClose, channels, channel }: NewTaskProps) {
  const { db } = useSite();
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [chosen, setChosen] = useState<string | null>(null);
  const into = chosen ?? (channel || channels[0]?.id);

  const file = useAction(
    async (event: FormEvent) => {
      event.preventDefault();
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
    <Dialog open={open} onOpenChange={onClose}>
      <DialogContent>
        <form onSubmit={file.run}>
          <DialogHeader>
            <DialogTitle>New task</DialogTitle>
          </DialogHeader>
          <Field>
            <FieldLabel>Title</FieldLabel>
            <Input value={title} onChange={(event) => setTitle(event.target.value)} placeholder="What is to be done" />
          </Field>
          <Field>
            <FieldLabel>Channel</FieldLabel>
            <Select value={into} onValueChange={setChosen}>
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {channels.map(({ id, data }) => (
                  <SelectItem key={id} value={id}>
                    {data.title ?? id}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <Field>
            <FieldLabel>What an agent needs to know</FieldLabel>
            <Editor value={body} onChange={setBody} placeholder="Where to look, and how to tell that it is done" />
          </Field>
          <DialogFooter>
            <Button disabled={!title.trim() || !into || file.pending}>File task</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
