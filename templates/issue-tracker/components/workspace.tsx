import { createContext, use, type ReactNode } from "react";
import { useAction, useEnv, useLive, useViewer } from "flamingo/react";
import type Tracker from "@/bindings/tracker";
import type { IssueChanges } from "@/bindings/tracker";
import type { Issue } from "@/lib/issues";

interface Named {
  name: string;
}
interface Colored extends Named {
  color: string;
}
interface Team extends Named {
  /** "ENG", the start of its issues' identifiers. */
  key: string;
  icon?: string;
}

const WorkspaceContext = createContext<ReturnType<typeof useWorkspaceData> | null>(null);

export function Workspace({ children }: { children: ReactNode }) {
  return <WorkspaceContext value={useWorkspaceData()}>{children}</WorkspaceContext>;
}

/**
 * What every part of the page works with: `teams`, `projects`, `cycles`, `labels` and `issues` (live),
 * `me` (the viewer), `tracker()` and `editIssue(issue, changes)`.
 */
export function useWorkspace() {
  const workspace = use(WorkspaceContext);
  if (!workspace) throw new Error("useWorkspace() needs a <Workspace> around it.");
  return workspace;
}

function useWorkspaceData() {
  const me = useViewer();
  const { TRACKER } = useEnv<{ TRACKER: Tracker }>();
  const teams = useLive<Team>("teams", { limit: 20 });
  const projects = useLive<Colored>("projects", { limit: 50 });
  const cycles = useLive<Named>("cycles", { limit: 50 });
  const labels = useLive<Colored>("labels", { limit: 50 });
  const issues = useLive<Issue["data"]>("issues", { orderBy: [{ field: "number", dir: "desc" }], limit: 100 });

  // Every write goes through this binding, as agents' do: it decides who may close or delete an issue,
  // and mints issue numbers. The live queries above show the result as soon as it is written.
  const tracker = () => {
    if (!TRACKER) throw new Error("Nothing can be changed here: the TRACKER binding needs a deployed site, and your access to it.");
    return TRACKER;
  };
  const { run: editIssue } = useAction((issue: Issue, changes: IssueChanges) => tracker().issue(issue.data.identifier).edit(changes));

  return { teams, projects, cycles, labels, issues, me, tracker, editIssue };
}
