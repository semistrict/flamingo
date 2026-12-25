import { useState } from "react";
import { Button, Input, Stack } from "flamingo/react";
import BookMarked from "flamingo/icons/book-marked";
import Inbox from "flamingo/icons/inbox";
import Lock from "flamingo/icons/lock";
import Menu from "flamingo/icons/menu";
import { usePins } from "./pins.jsx";

export function Sidebar({ account, current }) {
  const { me, repos = [] } = account.data ?? {};
  const pins = usePins();
  const [filter, setFilter] = useState("");
  /** On a narrow screen, where the sidebar is a menu. */
  const [shown, setShown] = useState(false);
  const pinned = pins.records.map((pin) => pin.data.repo).sort((a, b) => a.localeCompare(b));
  const found = repos.filter((repo) => repo.full_name.toLowerCase().includes(filter.trim().toLowerCase())).slice(0, 60);
  const link = (name, isPrivate) => <RepoLink key={name} name={name} login={me?.login} current={name === current} isPrivate={isPrivate} />;

  return (
    <aside className={shown ? "shown" : undefined} onClick={(event) => event.target.closest("a") && setShown(false)}>
      <div className="me">
        <div className="avatar" aria-hidden="true">
          {me ? me.login[0].toUpperCase() : "?"}
        </div>
        <div>
          <b>{me?.login ?? (account.loading ? "Loading…" : "Not connected")}</b>
          {me && <div className="muted">{me.public_repos + (me.total_private_repos ?? 0)} repositories</div>}
        </div>
        <Button variant="ghost" size="icon" className="menu-button" aria-label="Inbox and repositories" aria-expanded={shown} onClick={() => setShown(!shown)}><Menu /></Button>
      </div>
      <nav aria-label="Desk">
        <a className="nav-link" href="#/" aria-current={current ? undefined : "page"}>
          <Inbox /> <span>Inbox</span>
        </a>
      </nav>
      <nav aria-label="Pinned">
        <h2 className="side-title">Pinned</h2>
        {pinned.map((name) => link(name))}
        {pinned.length === 0 && <span className="muted">{pins.error?.message ?? "Pin repos to keep them here."}</span>}
      </nav>
      <Stack gap="xs">
        <h2 className="side-title">Repositories</h2>
        <Input aria-label="Filter repositories" placeholder="Filter repositories…" value={filter} onChange={(event) => setFilter(event.target.value)} />
        <nav aria-label="Repositories">{found.map((repo) => link(repo.full_name, repo.private))}</nav>
      </Stack>
    </aside>
  );
}

function RepoLink({ name, login, current, isPrivate }) {
  const [owner, repo] = name.split("/");
  return (
    <a className="nav-link" href={`#/repo/${name}`} aria-current={current ? "page" : undefined}>
      <BookMarked /> <span>{owner === login ? repo : name}</span>
      {isPrivate && <Lock aria-label="Private" size={13} />}
    </a>
  );
}
