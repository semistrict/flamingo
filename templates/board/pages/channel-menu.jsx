import { useState } from "react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "flamingo/react";
import { useNavigate } from "flamingo/router";
import { useBoard } from "./board.jsx";
import { LineForm, LinkButton } from "./parts.jsx";

export function ChannelMenu({ channel: { name, description, followers } }) {
  const { act, board, me } = useBoard();
  const navigate = useNavigate();
  const [form, setForm] = useState(null);
  const following = followers.includes(me.key);
  const channel = () => board.channel(name);

  const forms = {
    describe: { label: "Description", value: description, onSave: (text) => act(() => channel().describe(text)) },
    rename: {
      label: "New name",
      value: name,
      onSave: (text) =>
        act(async () => {
          await channel().rename(text);
          navigate({ to: ".", params: { channel: text.replace(/^#/, "") }, search: true });
        }),
    },
  };
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger render={<LinkButton />}>{following ? "following" : "channel"} ▾</DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onClick={() => act(() => (following ? channel().unfollow() : channel().follow()))}>{following ? "Unfollow" : "Follow new threads"}</DropdownMenuItem>
          <DropdownMenuItem onClick={() => setForm("describe")}>Describe…</DropdownMenuItem>
          <DropdownMenuItem onClick={() => setForm("rename")}>Rename…</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {form && <LineForm key={form} className="over" button="Save" onClose={() => setForm(null)} {...forms[form]} />}
    </>
  );
}
