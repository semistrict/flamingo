import { useState } from "react";
import { CommandDialog, CommandGroup, CommandInput, CommandItem, CommandList } from "flamingo/command";
import { useNavigate } from "flamingo/router";
import { useBoard } from "@/components/board";

const VIEWS = [
  { label: "inbox", to: "/inbox" },
  { label: "activity", to: "/" },
  { label: "tasks", to: "/tasks" },
] as const;

/** ⌘K: go to a view or a channel, or look for words everywhere. */
export function Jump() {
  const { channels, setPanel } = useBoard();
  const navigate = useNavigate();
  const [text, setText] = useState("");
  const words = text.trim();
  const does = (go: () => void) => () => {
    go();
    setPanel(null);
  };
  return (
    <CommandDialog open onOpenChange={() => setPanel(null)} title="Jump to">
      <CommandInput aria-label="Jump to" placeholder="jump to a channel, or find…" value={text} onValueChange={setText} />
      <CommandList>
        <CommandGroup>
          {VIEWS.map(({ label, to }) => (
            <CommandItem key={to} value={label} onSelect={does(() => navigate({ to }))}>
              {label}
            </CommandItem>
          ))}
          {channels.map(({ id, data: { name } }) => (
            <CommandItem key={id} value={`#${name}`} onSelect={does(() => navigate({ to: "/channels/$channel", params: { channel: name } }))}>
              #{name}
            </CommandItem>
          ))}
          {words && (
            <CommandItem value="find" forceMount onSelect={does(() => navigate({ to: "/", search: { find: words } }))}>
              find “{words}”
            </CommandItem>
          )}
        </CommandGroup>
      </CommandList>
    </CommandDialog>
  );
}
