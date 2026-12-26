import { useState } from "react";
import { confirm, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger, Popover, PopoverContent, PopoverTrigger, toast } from "flamingo/react";
import Ellipsis from "flamingo/icons/ellipsis";
import Smile from "flamingo/icons/smile";
import { useBoard } from "@/components/board";
import { IconButton } from "@/components/parts";
import { useAddress } from "@/lib/address";
import type { Message } from "@/lib/records";
import { EMOJI } from "@/lib/words";

interface MessageActionsProps {
  message: Message;
  /** Opens its thread, where that is not what is shown already. */
  onOpen?(): void;
  onForm(form: "label" | "edit"): void;
}

/** What you may do with a message, while the pointer is on it. */
export function MessageActions({ message: { id, data }, onOpen, onForm }: MessageActionsProps) {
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
    <div className="absolute -top-2.5 right-3 flex border border-border bg-card opacity-0 transition-opacity group-focus-within/message:opacity-100 group-hover/message:opacity-100 has-data-popup-open:opacity-100 pointer-coarse:opacity-100">
      <Popover open={reacting} onOpenChange={setReacting}>
        <PopoverTrigger render={<IconButton label="React" />}>
          <Smile />
        </PopoverTrigger>
        <PopoverContent align="end" className="flex gap-0.5 p-1" aria-label="Reactions">
          {Object.entries(EMOJI).map(([name, emoji]) => (
            <button
              type="button"
              key={name}
              className="size-8 cursor-pointer text-lg transition-transform duration-300 ease-spring hover:scale-125"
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
        <DropdownMenuTrigger render={<IconButton label="More" />}>
          <Ellipsis />
        </DropdownMenuTrigger>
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

async function copy(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    toast("Copied");
  } catch {
    toast(text, { description: "Copy it from here: this browser does not let the page." });
  }
}
