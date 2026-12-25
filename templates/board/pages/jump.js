import { html, useEffect, useRef, useState } from "/npm/htm@3.1.1/preact/standalone/+esm";
import { useBoard } from "./context.js";

/** ⌘K: go to a view or a channel, or look for words everywhere. */
export function Jump() {
  const { channels, go } = useBoard();
  const [text, setText] = useState("");
  const [at, setAt] = useState(0);
  const dialog = useRef(null);
  useEffect(() => {
    dialog.current.showModal();
    dialog.current.querySelector("input").focus();
  }, []);

  const places = [
    ...["inbox", "activity", "tasks"].map((view) => ({ label: view, to: { view: view === "activity" ? null : view, channel: null, find: null } })),
    ...channels.map(({ data }) => ({ label: `#${data.name}`, to: { channel: data.name, view: null, find: null } })),
  ].filter(({ label }) => label.includes(text.trim().toLowerCase()));
  if (text.trim()) places.push({ label: `find “${text.trim()}”`, to: { find: text.trim(), view: null, channel: null } });
  const choose = (place) => place && go({ ...place.to, jump: false });
  const onKeyDown = (event) => {
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (step) {
      event.preventDefault();
      setAt((at + step + places.length) % places.length);
    } else if (event.key === "Enter") {
      event.preventDefault();
      choose(places[at]);
    }
  };
  return html`
    <dialog class="jump" ref=${dialog} aria-label="Jump to" onClose=${() => go({ jump: false })} onClick=${(e) => e.target === dialog.current && dialog.current.close()}>
      <input class="fl-input" role="combobox" aria-expanded="true" aria-controls="places" aria-activedescendant=${`place-${at}`} aria-label="Jump to" placeholder="jump to a channel, or find…" value=${text} onInput=${(e) => (setText(e.target.value), setAt(0))} onKeyDown=${onKeyDown} />
      <ul id="places" role="listbox">${places.slice(0, 12).map((place, i) => html`<li id=${`place-${i}`} role="option" aria-selected=${String(i === at)} onMouseEnter=${() => setAt(i)} onClick=${() => choose(place)}>${place.label}</li>`)}</ul>
    </dialog>
  `;
}
