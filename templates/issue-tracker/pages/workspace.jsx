import { createContext, use } from "react";
import { useAction, useEnv, useLive, useViewer } from "flamingo/react";

const WorkspaceContext = createContext(null);

/**
 * What every part of the page works with: `teams`, `projects`, `cycles`, `labels` and `issues` (live),
 * `me` (the viewer's name), `tracker()` and `editIssue(issue, changes)`.
 */
export const useWorkspace = () => use(WorkspaceContext);

export function Workspace({ children }) {
  const viewer = useViewer();
  const { TRACKER } = useEnv();
  const teams = useLive("teams", { limit: 20 });
  const projects = useLive("projects", { limit: 50 });
  const cycles = useLive("cycles", { limit: 50 });
  const labels = useLive("labels", { limit: 50 });
  const issues = useLive("issues", { orderBy: [{ field: "number", dir: "desc" }], limit: 100 });

  // Every write goes through this binding, as agents' do: it decides who may close or delete an issue,
  // and mints issue numbers. The live queries above show the result as soon as it is written.
  const tracker = () => {
    if (!TRACKER) throw new Error("Nothing can be changed here: the TRACKER binding needs a deployed site, and your access to it.");
    return TRACKER;
  };
  const edit = useAction((issue, changes) => tracker().issue(issue.data.identifier).edit(changes));

  const workspace = { teams, projects, cycles, labels, issues, me: viewer.name ?? viewer.uid ?? "", tracker, editIssue: edit.run };
  return <WorkspaceContext value={workspace}>{children}</WorkspaceContext>;
}
