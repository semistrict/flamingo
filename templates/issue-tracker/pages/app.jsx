import { useRef, useState } from "react";
import { Alert, AlertAction, Button, Empty, Kbd, SidebarInset, SidebarProvider, useShortcuts } from "flamingo/react";
import { createRootRoute, createRoute, createRouter, RouterProvider, useNavigate, useParams } from "flamingo/router";
import { CommandPalette } from "./command-palette.jsx";
import { IssueBoard } from "./issue-board.jsx";
import { IssueDetails } from "./issue-details.jsx";
import { IssueList } from "./issue-list.jsx";
import { nextPriority, nextStatus, NO_FILTERS, select } from "./issues.js";
import { NewIssue } from "./new-issue.jsx";
import { Places } from "./sidebar.jsx";
import { Toolbar } from "./toolbar.jsx";
import { useWorkspace, Workspace } from "./workspace.jsx";
import "./app.css";

// The open issue is in the address, /issues/ENG-101, so a link leads to it. The others stay beside it,
// so both pages are the tracker.
const root = createRootRoute({ component: Tracker });
const pages = ["/", "/issues/$key"].map((path) => createRoute({ getParentRoute: () => root, path }));
const router = createRouter({ routeTree: root.addChildren(pages) });

export default function App() {
  return (
    <Workspace>
      <title>Issue Tracker</title>
      <RouterProvider router={router} />
    </Workspace>
  );
}

function Tracker() {
  const { issues, me, editIssue } = useWorkspace();
  const navigate = useNavigate();
  const { key: openKey } = useParams({ strict: false });
  const [team, setTeam] = useState(null);
  const [scope, setScope] = useState({ kind: "view", id: "all" });
  const [filters, setFilters] = useState(NO_FILTERS);
  const [display, setDisplay] = useState("list");
  /** The identifier of the row or card the keys act on. */
  const [selectedKey, setSelectedKey] = useState(openKey);
  /** The status a new issue starts with, while its form is open. */
  const [creating, setCreating] = useState(null);
  const [commanding, setCommanding] = useState(false);
  const search = useRef(null);

  const shown = select(issues.records, { team, scope, me, filters });
  const selected = shown.find(({ data }) => data.identifier === selectedKey);
  const opened = issues.records.find(({ data }) => data.identifier === openKey);

  // Back leaves the tracker, however many issues you looked at, and the list stays where it is.
  const stay = { replace: true, resetScroll: false };
  const open = (key) => {
    setSelectedKey(key);
    navigate({ to: "/issues/$key", params: { key }, ...stay });
  };
  const close = () => {
    // Leaving a field is what saves it.
    document.activeElement?.blur();
    navigate({ to: "/", ...stay });
  };
  const step = (by) => () => {
    const at = shown.indexOf(selected);
    setSelectedKey(shown[Math.max(0, Math.min(at + by, shown.length - 1))]?.data.identifier ?? null);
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
    Enter: selected && (() => open(selected.data.identifier)),
    s: selected && (() => editIssue(selected, { status: nextStatus(selected) })),
    p: selected && (() => editIssue(selected, { priority: nextPriority(selected) })),
    Escape: opened && close,
  });

  const Issues = display === "list" ? IssueList : IssueBoard;
  return (
    <SidebarProvider>
      <Places team={team} onTeam={setTeam} scope={scope} onScope={setScope} onCreate={() => setCreating("todo")} onCommand={() => setCommanding(true)} />
      <SidebarInset className="main">
        <Toolbar scope={scope} count={shown.length} filters={filters} onFilters={setFilters} display={display} onDisplay={setDisplay} onCreate={() => setCreating("todo")} searchRef={search} />
        <div className="content">
          <div className="issues">
            {issues.error ? (
              <Alert variant="destructive" className="notice">
                {issues.error.message}
                <AlertAction>
                  <Button variant="outline" size="sm" onClick={issues.resync}>Retry</Button>
                </AlertAction>
              </Alert>
            ) : (
              <Issues issues={shown} selectedKey={selectedKey} onOpen={open} onCreate={setCreating} searching={filters.search !== ""} />
            )}
            {issues.status === "live" && shown.length === 0 && (
              <Empty className="notice">No issues match the current filters. Press <Kbd>C</Kbd> to create one.</Empty>
            )}
          </div>
          {opened && <IssueDetails key={opened.id} issue={opened} onClose={close} />}
        </div>
      </SidebarInset>
      {creating && <NewIssue team={team} status={creating} onCreated={open} onClose={() => setCreating(null)} />}
      <CommandPalette open={commanding} onOpenChange={setCommanding} display={display} onDisplay={toggleDisplay} onScope={setScope} onIssue={open} onCreate={() => setCreating("todo")} />
    </SidebarProvider>
  );
}
