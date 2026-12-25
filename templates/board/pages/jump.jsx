import { useState } from "react";
import { Dialog, DialogContent, Input } from "flamingo/react";
import { useNavigate } from "flamingo/router";
import { useBoard } from "./board.jsx";

/** ⌘K: go to a view or a channel, or look for words everywhere. */
export function Jump() {
  const { channels, setPanel } = useBoard();
  const navigate = useNavigate();
  const [text, setText] = useState("");
  const [at, setAt] = useState(0);

  const words = text.trim();
  const places = [
    { label: "inbox", to: "/inbox" },
    { label: "activity", to: "/" },
    { label: "tasks", to: "/tasks" },
    ...channels.map(({ data }) => ({ label: `#${data.name}`, to: "/channels/$channel", params: { channel: data.name } })),
  ].filter(({ label }) => label.includes(words.toLowerCase()));
  if (words) places.push({ label: `find “${words}”`, to: "/", search: { find: words } });
  const shown = places.slice(0, 12);

  const choose = (place) => {
    if (!place) return;
    const { label, ...link } = place;
    navigate(link);
    setPanel(null);
  };
  const onKeyDown = (event) => {
    if (event.nativeEvent.isComposing) return;
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (step) setAt((at + step + shown.length) % shown.length);
    else if (event.key === "Enter") choose(shown[at]);
    else return;
    event.preventDefault();
  };
  return (
    <Dialog open onOpenChange={() => setPanel(null)}>
      <DialogContent aria-label="Jump to" showCloseButton={false} className="jump" style={{ width: 480 }}>
        <Input
          role="combobox"
          aria-expanded
          aria-controls="places"
          aria-activedescendant={`place-${at}`}
          aria-label="Jump to"
          placeholder="jump to a channel, or find…"
          value={text}
          onChange={(event) => {
            setText(event.target.value);
            setAt(0);
          }}
          onKeyDown={onKeyDown}
        />
        <ul id="places" role="listbox" aria-label="Places">
          {shown.map((place, i) => (
            <li key={place.label} id={`place-${i}`} role="option" aria-selected={i === at} onMouseMove={() => setAt(i)} onClick={() => choose(place)}>
              {place.label}
            </li>
          ))}
        </ul>
      </DialogContent>
    </Dialog>
  );
}
