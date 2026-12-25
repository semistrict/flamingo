import { confirm, Menu, Popover, toast } from "flamingo/react";
import { useBoard } from "./board.jsx";
import { IconButton } from "./parts.jsx";
import { EMOJI } from "./words.js";

/** What you may do with a message, while the pointer is on it. `onForm` opens its "label" or "edit" form. */
export function MessageActions({ id, data, onOpen, onForm }) {
  const { act, board, me, go } = useBoard();
  const message = () => board.message(id);
  const mine = data.author.uid === me.uid;

  const makeTask = () =>
    act(async () => {
      await message().makeTask();
      go({ thread: id });
    });
  const remove = async () => {
    if (await confirm({ title: "Delete this message?", description: "Its replies stay.", confirmText: "Delete", destructive: true })) act(() => message().delete());
  };
  return (
    <div className="actions">
      <Popover align="end" className="emoji" aria-label="Reactions" trigger={<IconButton icon="react" label="React" />}>
        {(close) =>
          Object.entries(EMOJI).map(([name, emoji]) => (
            <button
              type="button"
              key={name}
              aria-label={name}
              onClick={() => {
                close();
                act(() => message().react(name));
              }}
            >
              {emoji}
            </button>
          ))
        }
      </Popover>
      <Menu
        align="end"
        trigger={<IconButton icon="more" label="More" />}
        items={[
          onOpen && { label: "Reply in thread", onSelect: onOpen },
          { label: "Label…", onSelect: () => onForm("label") },
          data.root === id && !data.task && { label: "Make it a task", onSelect: makeTask },
          { label: "Copy ID", onSelect: () => copy(id) },
          mine && { label: "Edit", onSelect: () => onForm("edit") },
          (mine || me.owner) && { label: "Delete", destructive: true, onSelect: remove },
        ]}
      />
    </div>
  );
}

async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast("Copied");
  } catch {
    toast({ title: text, description: "Copy it from here: this browser does not let the page." });
  }
}
