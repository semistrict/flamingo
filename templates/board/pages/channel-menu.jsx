import { useState } from "react";
import { Menu } from "flamingo/react";
import { useBoard } from "./board.jsx";
import { LineForm, LinkButton } from "./parts.jsx";

export function ChannelMenu({ channel: { name, description, followers } }) {
  const { act, board, go, me } = useBoard();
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
          go({ channel: text.replace(/^#/, "") });
        }),
    },
  };
  return (
    <>
      <Menu
        align="end"
        trigger={<LinkButton>{following ? "following" : "channel"} ▾</LinkButton>}
        items={[
          { label: following ? "Unfollow" : "Follow new threads", onSelect: () => act(() => (following ? channel().unfollow() : channel().follow())) },
          { label: "Describe…", onSelect: () => setForm("describe") },
          { label: "Rename…", onSelect: () => setForm("rename") },
        ]}
      />
      {form && <LineForm key={form} className="over" button="Save" onClose={() => setForm(null)} {...forms[form]} />}
    </>
  );
}
