import { useState } from "react";
import { Dialog } from "flamingo/react";
import { statusOf, VIEWS } from "./issues.js";
import { useWorkspace } from "./workspace.jsx";

const MOST = 14;

/** ⌘K: every command, project and issue, to find by typing and run with Enter. */
export function CommandPalette({ display, onDisplay, onScope, onOpen, onCreate, onClose }) {
  const { projects, issues } = useWorkspace();
  const [text, setText] = useState("");
  const [at, setAt] = useState(0);

  const commands = [
    { id: "new", icon: "+", label: "Create new issue", hint: "C", run: onCreate },
    { id: "display", icon: "⊞", label: `Switch to ${display === "list" ? "Board" : "List"} view`, hint: "B", run: onDisplay },
    ...VIEWS.map(({ id, icon, title }) => ({ id, icon, label: `Go to ${title}`, run: () => onScope({ kind: "view", id }) })),
    ...projects.records.map(({ id, data }) => ({ id, icon: "◆", label: `Project: ${data.name}`, run: () => onScope({ kind: "project", id }) })),
    ...issues.records.map((issue) => ({
      id: issue.id,
      icon: statusOf(issue).symbol,
      label: `${issue.data.identifier} ${issue.data.title}`,
      hint: issue.data.assignee || "Unassigned",
      run: () => onOpen(issue.id),
    })),
  ];
  const words = text.trim().toLowerCase();
  const found = commands.filter(({ label, hint = "" }) => `${label} ${hint}`.toLowerCase().includes(words)).slice(0, MOST);

  const choose = (command) => {
    onClose();
    command?.run();
  };
  const onKeyDown = (event) => {
    if (event.nativeEvent.isComposing) return;
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (step) setAt(Math.max(0, Math.min(at + step, found.length - 1)));
    else if (event.key === "Enter") choose(found[at]);
    else return;
    event.preventDefault();
  };

  return (
    <Dialog open onClose={onClose} aria-label="Command palette" className="palette" style={{ width: 560 }}>
      <input
        role="combobox"
        aria-expanded
        aria-controls="commands"
        aria-activedescendant={found[at] && `command-${at}`}
        aria-label="Command or issue"
        placeholder="Type a command or search issues…"
        value={text}
        onChange={(event) => {
          setText(event.target.value);
          setAt(0);
        }}
        onKeyDown={onKeyDown}
      />
      <div id="commands" role="listbox" aria-label="Commands and issues">
        {found.map((command, index) => (
          <div
            key={command.id}
            id={`command-${index}`}
            role="option"
            aria-selected={index === at}
            ref={(element) => {
              if (index === at) element?.scrollIntoView({ block: "nearest" });
            }}
            onMouseMove={() => setAt(index)}
            onClick={() => choose(command)}
          >
            <span>{command.icon}</span>
            <span className="palette-label">{command.label}</span>
            <span className="muted">{command.hint}</span>
          </div>
        ))}
        {found.length === 0 && <p className="muted">No matching commands or issues.</p>}
      </div>
    </Dialog>
  );
}
