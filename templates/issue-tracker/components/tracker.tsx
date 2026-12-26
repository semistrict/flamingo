import { useRef, useState, type ReactNode } from "react";
import { Alert, AlertAction, Button, Empty, Kbd, SidebarInset, SidebarProvider, useShortcuts } from "flamingo/react";
import { useNavigate, useParams } from "flamingo/router";
import { CommandPalette } from "@/components/command-palette";
import { IssueBoard } from "@/components/issue-board";
import { IssueList } from "@/components/issue-list";
import { NewIssue } from "@/components/new-issue";
import { Places } from "@/components/sidebar";
import { Toolbar } from "@/components/toolbar";
import { useWorkspace } from "@/components/workspace";
import type { Status } from "@/bindings/tracker";
import { nextPriority, nextStatus, NO_FILTERS, select, type Issue, type Scope } from "@/lib/issues";

/** What the list and the board both take. */
export interface IssuesProps {
  issues: Issue[];
  /** The identifier of the one the keys act on. */
  selectedKey: string | undefined;
  onOpen(key: string): void;
  onCreate(status: Status): void;
  searching: boolean;
}

/** Every issue, as a list or a board. `children` is the one that is open, beside them. */
export function Tracker({ children }: { children: ReactNode }) {
  const { issues, me, editIssue } = useWorkspace();
  const navigate = useNavigate();
  const { key: openKey } = useParams({ strict: false });
  const [team, setTeam] = useState<string | null>(null);
  const [scope, setScope] = useState<Scope>({ kind: "view", id: "all" });
  const [filters, setFilters] = useState(NO_FILTERS);
  const [display, setDisplay] = useState<"list" | "board">("list");
  /** The identifier of the row or card the keys act on. */
  const [selectedKey, setSelectedKey] = useState(openKey);
  /** The status a new issue starts with, while its form is open. */
  const [creating, setCreating] = useState<Status | null>(null);
  const [commanding, setCommanding] = useState(false);
  const search = useRef<HTMLInputElement>(null);

  const shown = select(issues.records, { team, scope, me, filters });
  const selected = shown.find(({ data }) => data.identifier === selectedKey);

  const open = (key: string) => {
    setSelectedKey(key);
    // Back leaves the tracker, however many issues you looked at, and the list stays where it is.
    navigate({ to: "/issues/$key", params: { key }, replace: true, resetScroll: false });
  };
  const step = (by: 1 | -1) => () => {
    const at = shown.findIndex(({ data }) => data.identifier === selectedKey);
    setSelectedKey(shown[Math.max(0, Math.min(at + by, shown.length - 1))]?.data.identifier);
  };
  const toggleDisplay = () => setDisplay(display === "list" ? "board" : "list");

  useShortcuts({
    "mod+k": () => setCommanding(!commanding),
    c: () => setCreating("todo"),
    "/": () => search.current?.focus(),
    b: toggleDisplay,
    j: step(1),
    ArrowDown: step(1),
    k: step(-1),
    ArrowUp: step(-1),
    Enter: selected && (() => open(selected.data.identifier)),
    s: selected && (() => editIssue(selected, { status: nextStatus(selected) })),
    p: selected && (() => editIssue(selected, { priority: nextPriority(selected) })),
  });

  const Issues = display === "list" ? IssueList : IssueBoard;
  return (
    <SidebarProvider>
      <Places team={team} onTeam={setTeam} scope={scope} onScope={setScope} onCreate={() => setCreating("todo")} onCommand={() => setCommanding(true)} />
      <SidebarInset className="flex min-w-0 flex-col">
        <Toolbar scope={scope} count={shown.length} filters={filters} onFilters={setFilters} display={display} onDisplay={setDisplay} onCreate={() => setCreating("todo")} searchRef={search} />
        <div className="flex flex-1 items-stretch">
          <div className="min-w-0 flex-1">
            {issues.error ? (
              <Alert variant="destructive" className="m-6">
                {issues.error.message}
                <AlertAction>
                  <Button variant="outline" size="sm" onClick={issues.resync}>Retry</Button>
                </AlertAction>
              </Alert>
            ) : (
              <Issues issues={shown} selectedKey={selectedKey} onOpen={open} onCreate={setCreating} searching={filters.search !== ""} />
            )}
            {issues.status === "live" && shown.length === 0 && (
              <Empty className="m-6">No issues match the current filters. Press <Kbd>C</Kbd> to create one.</Empty>
            )}
          </div>
          {children}
        </div>
      </SidebarInset>
      {creating && <NewIssue team={team} status={creating} onCreated={open} onClose={() => setCreating(null)} />}
      <CommandPalette open={commanding} onOpenChange={setCommanding} display={display} onDisplay={toggleDisplay} onScope={setScope} onIssue={open} onCreate={() => setCreating("todo")} />
    </SidebarProvider>
  );
}
