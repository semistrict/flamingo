import { useState } from "react";
import { Button, Kbd, useSite } from "flamingo/react";
import IterationCw from "flamingo/icons/iteration-cw";
import Menu from "flamingo/icons/menu";
import Plus from "flamingo/icons/plus";
import Search from "flamingo/icons/search";
import Users from "flamingo/icons/users";
import { Dot } from "./issue-marks.jsx";
import { inScope, VIEWS } from "./issues.js";
import { useWorkspace } from "./workspace.jsx";

export function Sidebar({ team, onTeam, scope, onScope, onCreate, onCommand }) {
  const { site } = useSite();
  const { teams, projects, cycles, issues, me } = useWorkspace();
  /** On a narrow screen, where the sidebar is a menu. */
  const [shown, setShown] = useState(false);

  const within = (kind, id) => issues.records.filter((issue) => inScope(issue, { kind, id }, me));
  const choose = (action) => () => {
    action();
    setShown(false);
  };
  const place = (kind, id) => ({
    current: scope.kind === kind && scope.id === id,
    onClick: choose(() => onScope({ kind, id })),
  });

  return (
    <nav className={shown ? "sidebar shown" : "sidebar"} aria-label="Workspace">
      <div className="workspace">
        <span className="workspace-mark">{site.info.siteName[0]?.toUpperCase()}</span>
        <span className="workspace-name">{site.info.siteName}</span>
        <Button variant="ghost" size="icon-sm" aria-label="Find a command or issue (⌘K)" onClick={onCommand}><Search /></Button>
        <Button variant="ghost" className="menu-button" size="icon-sm" aria-label="Views, teams and projects" aria-expanded={shown} onClick={() => setShown(!shown)}><Menu /></Button>
        <Button variant="ghost" size="icon-sm" aria-label="New issue (C)" onClick={onCreate}><Plus /></Button>
      </div>
      <Group title="Views">
        {VIEWS.map(({ id, label, Icon }) => (
          <Item key={id} icon={<Icon />} label={label} note={within("view", id).length} {...place("view", id)} />
        ))}
      </Group>
      <Group title="Teams">
        <Item icon={<Users />} label="All Teams" current={team === null} onClick={choose(() => onTeam(null))} />
        {teams.records.map(({ id, data }) => (
          <Item key={id} icon={data.icon ?? "•"} label={data.name} note={data.key} current={team === id} onClick={choose(() => onTeam(id))} />
        ))}
      </Group>
      <Group title="Cycles">
        {cycles.records.map(({ id, data }) => {
          const all = within("cycle", id);
          const done = all.filter((issue) => issue.data.status === "done");
          const percent = all.length ? Math.round((done.length / all.length) * 100) : 0;
          return (
            <div key={id}>
              <Item icon={<IterationCw />} label={data.name} note={`${percent}%`} {...place("cycle", id)} />
              <div className="cycle-bar">
                <span style={{ width: `${percent}%` }} />
              </div>
            </div>
          );
        })}
      </Group>
      <Group title="Projects">
        {projects.records.map(({ id, data }) => (
          <Item key={id} icon={<Dot color={data.color} />} label={data.name} note={within("project", id).length} {...place("project", id)} />
        ))}
      </Group>
      <div className="sidebar-footer">
        <SyncStatus />
        <Kbd>⌘K</Kbd>
      </div>
    </nav>
  );
}

function Group({ title, children }) {
  return (
    <div className="nav-group">
      <h2 className="nav-heading">{title}</h2>
      {children}
    </div>
  );
}

function Item({ icon, label, note, current, onClick }) {
  return (
    <button type="button" className="nav-item" aria-current={current || undefined} onClick={onClick}>
      <span>{icon}</span>
      <span className="nav-label">{label}</span>
      <span className="count">{note}</span>
    </button>
  );
}

/** Whether what the page shows is up to date. */
function SyncStatus() {
  const { teams, projects, cycles, labels, issues } = useWorkspace();
  const waiting = [teams, projects, cycles, labels, issues].find(({ status }) => status !== "live");
  const status = waiting?.status ?? "live";
  const says = { live: "Live", connecting: "Connecting…", reconnecting: "Reconnecting…", error: "Not in sync" }[status] ?? status;
  return (
    <span className="sync-status" role="status" data-status={status}>
      {issues.fromCache ? "Syncing…" : says}
    </span>
  );
}
