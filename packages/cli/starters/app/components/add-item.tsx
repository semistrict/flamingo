import { useState, type FormEvent } from "react";
import { Button, Input, useAction, useSite } from "flamingo/react";
import type { ItemData } from "@/lib/items";

export function AddItem() {
  const { db } = useSite();
  const [title, setTitle] = useState("");
  // A write that flamingo.rules does not allow is shown as a message.
  const add = useAction(() => db.collection<ItemData>("items").create({ title: title.trim(), done: false }));

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (await add.run()) setTitle("");
  };
  return (
    <form className="flex gap-2" onSubmit={submit}>
      <Input aria-label="New item" placeholder="Add an item…" value={title} onChange={(event) => setTitle(event.target.value)} />
      <Button disabled={!title.trim() || add.pending}>Add</Button>
    </form>
  );
}
