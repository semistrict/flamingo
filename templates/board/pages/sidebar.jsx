import { useState } from "react";
import { Kbd, Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "flamingo/react";
import { useBoard } from "./board.jsx";
import { Avatar, IconButton, LineForm, LinkButton } from "./parts.jsx";

export function Sidebar() {
  const { act, board, channels, inbox, route, go, panel, setPanel } = useBoard();
  const [adding, setAdding] = useState(false);
  const unread = inbox.filter(({ data }) => data.unread > 0);

  const view = (name, label, unread) => (
    <NavItem label={label} unread={unread} current={route.view === name && (name !== null || !route.channel)} onClick={() => go({ view: name, channel: null, find: null })} />
  );
  const add = async (text) => {
    const name = text.replace(/^#/, "").toLowerCase();
    if (name && (await act(() => board.channel(name).describe("")))) go({ channel: name, view: null, find: null });
    return true;
  };
  return (
    <nav className={panel === "menu" ? "pane sidebar shown" : "pane sidebar"} aria-label="Board">
      <header className="bar">
        <strong>board</strong>
        <LinkButton title="Jump to… (⌘K)" onClick={() => setPanel("jump")}>
          <Kbd>⌘K</Kbd>
        </LinkButton>
      </header>
      <div className="navs">
        {view("inbox", "inbox", unread.length)}
        {view(null, "activity")}
        {view("tasks", "tasks")}
        <h2>
          channels <IconButton icon="plus" label="New channel" onClick={() => setAdding(!adding)} />
        </h2>
        {adding && <LineForm label="New channel" placeholder="www/errors" onSave={add} onClose={() => setAdding(false)} />}
        {withPrefixes(channels).map(({ id, name, label, depth }) => (
          <NavItem
            key={name}
            label={label}
            title={name}
            depth={depth}
            unread={unread.filter(({ data }) => data.channel === id).reduce((sum, { data }) => sum + data.unread, 0)}
            current={route.channel === name && !route.view}
            onClick={() => go({ channel: name, view: null, find: null })}
          />
        ))}
      </div>
      <footer>
        <ActAs />
      </footer>
    </nav>
  );
}

function NavItem({ label, title, depth, unread, current, onClick }) {
  const isChannel = depth !== undefined;
  return (
    <button type="button" className={isChannel && unread ? "nav unread" : "nav"} style={isChannel ? { paddingLeft: 8 + depth * 14 } : undefined} title={title} aria-current={current ? "page" : undefined} onClick={onClick}>
      <span>{label}</span>
      {unread ? <span className="count" aria-label={`${unread} unread`}>{unread}</span> : null}
    </button>
  );
}

/** "www/errors" and "www/metrics" under "www/"; a prefix shows everything below it. */
function withPrefixes(channels) {
  const rows = new Map();
  for (const { id, data } of channels) {
    const levels = data.name.split("/");
    for (let depth = 0; depth < levels.length - 1; depth++) {
      const name = `${levels.slice(0, depth + 1).join("/")}/`;
      rows.set(name, { name, label: `${levels[depth]}/`, depth });
    }
    rows.set(data.name, { id, name: data.name, label: `#${levels.at(-1)}`, depth: levels.length - 1 });
  }
  return [...rows.values()];
}

/** Whom you write as: yourself, or a profile of yours, which has an inbox and claims of its own. */
function ActAs() {
  const { me, person, route, go } = useBoard();
  const [adding, setAdding] = useState(false);
  const profiles = new Set([...(person?.data.profiles ?? []), ...(route.as ? [route.as] : [])]);
  const options = [
    { value: null, label: me.handle },
    ...[...profiles].map((profile) => ({ value: profile, label: profile })),
    { value: "+", label: "new profile…" },
  ];
  const add = (text) => {
    if (text) go({ as: text.toLowerCase() });
    return true;
  };
  return (
    <>
      {adding && <LineForm label="New profile" placeholder="reviewer" onSave={add} onClose={() => setAdding(false)} />}
      <div className="as">
        <Avatar name={me.name} />
        <span className="muted">as</span>
        <Select value={route.as} onValueChange={(profile) => (profile === "+" ? setAdding(true) : go({ as: profile }))}>
          <SelectTrigger size="sm" aria-label="Act as">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {options.map(({ value, label }) => (
              <SelectItem key={value} value={value}>
                {label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
    </>
  );
}
