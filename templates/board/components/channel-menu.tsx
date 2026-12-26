import { useState } from "react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "flamingo/react";
import { useNavigate } from "flamingo/router";
import type { ChannelDoc } from "@/bindings/board";
import { useBoard } from "@/components/board";
import { LineForm, LinkButton, type LineFormProps } from "@/components/parts";

export function ChannelMenu({ channel: { name, description, followers } }: { channel: ChannelDoc }) {
  const { act, board, me } = useBoard();
  const navigate = useNavigate();
  const [form, setForm] = useState<"describe" | "rename" | null>(null);
  const following = followers.includes(me.key);
  const channel = () => board.channel(name);

  const forms: Record<"describe" | "rename", Pick<LineFormProps, "label" | "value" | "onSave">> = {
    describe: { label: "Description", value: description, onSave: (text) => act(() => channel().describe(text)) },
    rename: {
      label: "New name",
      value: name,
      onSave: (text) =>
        act(async () => {
          await channel().rename(text);
          navigate({ to: "/channels/$channel", params: { channel: text.replace(/^#/, "") }, search: true });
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
      {form && <LineForm key={form} className="absolute inset-x-0 top-13 z-2 border-b border-border bg-card px-5 py-2.5" button="Save" onClose={() => setForm(null)} {...forms[form]} />}
    </>
  );
}
