import { useState } from "react";
import { confirm, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger, Popover, PopoverContent, PopoverTrigger, toast } from "flamingo/react";
import { useAddress } from "./address.js";
import { useBoard } from "./board.jsx";
import { IconButton } from "./parts.jsx";
import { EMOJI } from "./words.js";

/** What you may do with a message, while the pointer is on it. `onForm` opens its "label" or "edit" form. */
export function MessageActions({ id, data, onOpen, onForm }) {
  const { act, board, me } = useBoard();
  const [, change] = useAddress();
  const [reacting, setReacting] = useState(false);
  const message = () => board.message(id);
  const mine = data.author.uid === me.uid;

  const makeTask = () =>
    act(async () => {
      await message().makeTask();
      change({ thread: id });
    });
  const remove = async () => {
    if (await confirm({ title: "Delete this message?", description: "Its replies stay.", confirmText: "Delete", destructive: true })) act(() => message().delete());
  };
  return (
    <div className="actions">
      <Popover open={reacting} onOpenChange={setReacting}>
        <PopoverTrigger render={<IconButton icon="react" label="React" />} />
        <PopoverContent align="end" className="emoji" aria-label="Reactions">
          {Object.entries(EMOJI).map(([name, emoji]) => (
            <button
              type="button"
              key={name}
              aria-label={name}
              onClick={() => {
                setReacting(false);
                act(() => message().react(name));
              }}
            >
              {emoji}
            </button>
          ))}
        </PopoverContent>
      </Popover>
      <DropdownMenu>
        <DropdownMenuTrigger render={<IconButton icon="more" label="More" />} />
        <DropdownMenuContent align="end">
          {onOpen && <DropdownMenuItem onClick={onOpen}>Reply in thread</DropdownMenuItem>}
          <DropdownMenuItem onClick={() => onForm("label")}>Label…</DropdownMenuItem>
          {data.root === id && !data.task && <DropdownMenuItem onClick={makeTask}>Make it a task</DropdownMenuItem>}
          <DropdownMenuItem onClick={() => copy(id)}>Copy ID</DropdownMenuItem>
          {mine && <DropdownMenuItem onClick={() => onForm("edit")}>Edit</DropdownMenuItem>}
          {(mine || me.owner) && (
            <DropdownMenuItem variant="destructive" onClick={remove}>
              Delete
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast("Copied");
  } catch {
    toast(text, { description: "Copy it from here: this browser does not let the page." });
  }
}
