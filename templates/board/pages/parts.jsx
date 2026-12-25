// The small things several parts of the page are made of.
import { Button, Input } from "flamingo/react";
import { Link } from "flamingo/router";
import Clock from "flamingo/icons/clock";
import Ellipsis from "flamingo/icons/ellipsis";
import ListChecks from "flamingo/icons/list-checks";
import ListFilter from "flamingo/icons/list-filter";
import Menu from "flamingo/icons/menu";
import Paperclip from "flamingo/icons/paperclip";
import Plus from "flamingo/icons/plus";
import Smile from "flamingo/icons/smile";
import Tag from "flamingo/icons/tag";
import X from "flamingo/icons/x";
import { useBoard } from "./board.jsx";

const ICONS = {
  close: X,
  plus: Plus,
  filter: ListFilter,
  attach: Paperclip,
  label: Tag,
  task: ListChecks,
  clock: Clock,
  react: Smile,
  more: Ellipsis,
  menu: Menu,
};

export function Icon({ name }) {
  const Shape = ICONS[name];
  return <Shape size={18} strokeWidth={1.7} />;
}

export function IconButton({ icon, label, ...props }) {
  return (
    <button type="button" className="icon" title={label} aria-label={label} {...props}>
      <Icon name={icon} />
    </button>
  );
}

export const LinkButton = (props) => <button type="button" className="link" {...props} />;

/** Opens the thread of message `id` beside what is shown. */
export const ThreadLink = ({ id, ...props }) => <Link to="." search={(now) => ({ ...now, thread: id })} {...props} />;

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
          <Button size="sm">{button}</Button>
          <Button size="sm" variant="ghost" type="button" onClick={onClose}>Cancel</Button>
        </>
      )}
    </form>
  );
}
