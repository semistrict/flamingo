import { useRef, useState } from "react";
import { Button, Empty, Kbd, useShortcuts } from "flamingo/react";
import { CommandPalette } from "./command-palette.jsx";
import { IssueBoard } from "./issue-board.jsx";
import { IssueDetails } from "./issue-details.jsx";
import { IssueList } from "./issue-list.jsx";
import { nextPriority, nextStatus, NO_FILTERS, select } from "./issues.js";
import { NewIssue } from "./new-issue.jsx";
import { Sidebar } from "./sidebar.jsx";
import { Toolbar } from "./toolbar.jsx";
import { useWorkspace, Workspace } from "./workspace.jsx";
import "./app.css";

export default function App() {
  return (
    <Workspace>
      <title>Issue Tracker</title>
      <Tracker />
    </Workspace>
  );
}

function Tracker() {
  const { issues, me, editIssue } = useWorkspace();
  const [team, setTeam] = useState(null);
  const [scope, setScope] = useState({ kind: "view", id: "all" });
  const [filters, setFilters] = useState(NO_FILTERS);
  const [display, setDisplay] = useState("list");
  const [selectedId, setSelectedId] = useState(null);
  const [openId, setOpenId] = useState(null);
  /** The status a new issue starts with, while its form is open. */
  const [creating, setCreating] = useState(null);
  const [commanding, setCommanding] = useState(false);
  const search = useRef(null);

  const shown = select(issues.records, { team, scope, me, filters });
  const selected = shown.find(({ id }) => id === selectedId);
  const opened = issues.byId.get(openId);

  const open = (id) => {
    setSelectedId(id);
    setOpenId(id);
  };
  const close = () => {
    // Leaving a field is what saves it.
    document.activeElement?.blur();
    setOpenId(null);
  };
  const step = (by) => () => {
    const at = shown.indexOf(selected);
    setSelectedId(shown[Math.max(0, Math.min(at + by, shown.length - 1))]?.id ?? null);
  };
  const toggleDisplay = () => setDisplay(display === "list" ? "board" : "list");

  useShortcuts({
    "mod+k": () => setCommanding(!commanding),
    c: () => setCreating("todo"),
    "/": () => search.current.focus(),
    b: toggleDisplay,
    j: step(1),
    ArrowDown: step(1),
    k: step(-1),
    ArrowUp: step(-1),
    Enter: selected && (() => open(selected.id)),
    s: selected && (() => editIssue(selected, { status: nextStatus(selected) })),
    p: selected && (() => editIssue(selected, { priority: nextPriority(selected) })),
    Escape: opened && close,
  });

  const Issues = display === "list" ? IssueList : IssueBoard;
  return (
    <div className="shell">
      <Sidebar team={team} onTeam={setTeam} scope={scope} onScope={setScope} onCreate={() => setCreating("todo")} onCommand={() => setCommanding(true)} />
      <main className="main">
        <Toolbar scope={scope} count={shown.length} filters={filters} onFilters={setFilters} display={display} onDisplay={setDisplay} onCreate={() => setCreating("todo")} searchRef={search} />
        <div className="content">
          <div className="issues">
            {issues.error ? (
              <Empty className="notice">
                <p>{issues.error.message}</p>
                <Button size="sm" onClick={issues.resync}>Retry</Button>
              </Empty>
            ) : (
              <Issues issues={shown} selectedId={selectedId} onOpen={open} onCreate={setCreating} searching={filters.search !== ""} />
            )}
            {issues.status === "live" && shown.length === 0 && (
              <Empty className="notice">No issues match the current filters. Press <Kbd>C</Kbd> to create one.</Empty>
            )}
          </div>
          {opened && <IssueDetails key={opened.id} issue={opened} onClose={close} />}
        </div>
      </main>
      {creating && <NewIssue team={team} status={creating} onCreated={open} onClose={() => setCreating(null)} />}
      {commanding && <CommandPalette display={display} onDisplay={toggleDisplay} onScope={setScope} onOpen={open} onCreate={() => setCreating("todo")} onClose={() => setCommanding(false)} />}
    </div>
  );
}
