import { useShortcuts } from "flamingo/react";
import { createFileRoute, useNavigate } from "flamingo/router";
import { IssueDetails } from "@/components/issue-details";
import { useWorkspace } from "@/components/workspace";

// The open issue is in the address, /issues/ENG-101, so a link leads to it.
export const Route = createFileRoute("/issues/$key")({ component: Issue });

function Issue() {
  const { key } = Route.useParams();
  const { issues } = useWorkspace();
  const navigate = useNavigate();
  const issue = issues.records.find(({ data }) => data.identifier === key);

  const close = () => {
    // Leaving a field is what saves it.
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    // Back leaves the tracker, and the list stays where it is.
    navigate({ to: "/", replace: true, resetScroll: false });
  };
  useShortcuts({ Escape: issue && close });

  return issue && <IssueDetails key={issue.id} issue={issue} onClose={close} />;
}
