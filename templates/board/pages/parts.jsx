// The small things several parts of the page are made of.
import { Button, Input } from "flamingo/react";
import { useBoard } from "./board.jsx";

const PATHS = {
  close: "M6 6l12 12M18 6L6 18",
  plus: "M12 5v14M5 12h14",
  filter: "M4 7h16M7 12h10M10 17h4",
  attach: "M20 11l-8.5 8.5a5 5 0 0 1-7-7L13 4a3.3 3.3 0 0 1 4.7 4.7L9.2 17.2a1.7 1.7 0 0 1-2.4-2.4L14.5 7",
  label: "M4 4h8l8 8-8 8-8-8zM8 8h.01",
  task: "M4 6l1.5 1.5L8 5M4 16l1.5 1.5L8 15M11 6h9M11 17h9",
  clock: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 7v5l3 2",
  react: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM9 10h.01M15 10h.01M8.5 14.5a4.5 4.5 0 0 0 7 0",
  more: "M5 12h.01M12 12h.01M19 12h.01",
  menu: "M4 7h16M4 12h16M4 17h16",
};

export function Icon({ name }) {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={PATHS[name]} />
    </svg>
  );
}

export function IconButton({ icon, label, ...props }) {
  return (
    <button type="button" className="icon" title={label} aria-label={label} {...props}>
      <Icon name={icon} />
    </button>
  );
}

export const LinkButton = (props) => <button type="button" className="link" {...props} />;

export function Avatar({ name }) {
  return (
    <span className="avatar" aria-hidden="true">
      {(name[0] ?? "?").toUpperCase()}
    </span>
  );
}

/** The line at the top of a view. On a narrow screen, it has the button for the sidebar. */
export function Bar({ title, about, children }) {
  const { panel, setPanel } = useBoard();
  return (
    <header className="bar">
      <IconButton icon="menu" label="Channels" className="icon narrow" onClick={() => setPanel(panel === "menu" ? null : "menu")} />
      <h1>{title}</h1>
      <span className="muted about">{about}</span>
      {children}
    </header>
  );
}

/** Whether a view follows what happens. */
export function Live({ status }) {
  return (
    <span className={status === "live" ? "live on" : "live"} role="status">
      {status}
    </span>
  );
}

/** One line of text to give. `onSave(text)` gives whether that worked, and the form closes if so. `button` names the button; without, there is Enter. */
export function LineForm({ label, placeholder, value, button, onSave, onClose, className = "row" }) {
  const submit = async (event) => {
    event.preventDefault();
    if (await onSave(new FormData(event.currentTarget).get("text").trim())) onClose();
  };
  const onKeyDown = (event) => {
    if (event.key !== "Escape") return;
    event.stopPropagation();
    onClose();
  };
  return (
    <form className={className} onSubmit={submit} onKeyDown={onKeyDown}>
      <Input size="sm" name="text" autoFocus aria-label={label} placeholder={placeholder} defaultValue={value} />
      {button && (
        <>
          <Button size="sm" variant="primary">{button}</Button>
          <Button size="sm" variant="ghost" type="button" onClick={onClose}>Cancel</Button>
        </>
      )}
    </form>
  );
}
