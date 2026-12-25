// What an issue can be, and which issues a view shows, in what order.
import Circle from "flamingo/icons/circle";
import CircleAlert from "flamingo/icons/circle-alert";
import CircleCheck from "flamingo/icons/circle-check";
import CircleDashed from "flamingo/icons/circle-dashed";
import CircleEllipsis from "flamingo/icons/circle-ellipsis";
import CircleX from "flamingo/icons/circle-x";
import CircleUser from "flamingo/icons/circle-user";
import Contrast from "flamingo/icons/contrast";
import Ellipsis from "flamingo/icons/ellipsis";
import Layers from "flamingo/icons/layers";
import SignalHigh from "flamingo/icons/signal-high";
import SignalLow from "flamingo/icons/signal-low";
import SignalMedium from "flamingo/icons/signal-medium";

export const STATUSES = [
  { id: "in_progress", label: "In Progress", Icon: Contrast, color: "var(--warning)" },
  { id: "in_review", label: "In Review", Icon: CircleEllipsis, color: "var(--chart-4)" },
  { id: "todo", label: "Todo", Icon: Circle, color: "var(--muted-foreground)" },
  { id: "backlog", label: "Backlog", Icon: CircleDashed, color: "var(--muted-foreground)" },
  { id: "done", label: "Done", Icon: CircleCheck, color: "var(--success)" },
  { id: "canceled", label: "Canceled", Icon: CircleX, color: "var(--destructive)" },
];
/** The way of an issue: the board's columns, and what a click on its status goes through. */
export const WORKFLOW = ["backlog", "todo", "in_progress", "in_review", "done"];

export const PRIORITIES = [
  { id: 1, label: "Urgent", Icon: CircleAlert, color: "var(--destructive)" },
  { id: 2, label: "High", Icon: SignalHigh, color: "var(--warning)" },
  { id: 3, label: "Medium", Icon: SignalMedium, color: "var(--chart-3)" },
  { id: 4, label: "Low", Icon: SignalLow, color: "var(--muted-foreground)" },
  { id: 0, label: "No priority", Icon: Ellipsis, color: "var(--muted-foreground)" },
];

export const statusOf = ({ data }) => STATUSES.find(({ id }) => id === data.status) ?? STATUSES.find(({ id }) => id === "todo");
export const priorityOf = ({ data }) => PRIORITIES.find(({ id }) => id === (data.priority ?? 0)) ?? PRIORITIES.at(-1);

export const nextStatus = (issue) => WORKFLOW[(WORKFLOW.indexOf(issue.data.status) + 1) % WORKFLOW.length];
export const nextPriority = (issue) => PRIORITIES[(PRIORITIES.indexOf(priorityOf(issue)) + 1) % PRIORITIES.length].id;

const ACTIVE = ["todo", "in_progress", "in_review"];

/** Who an issue is for, by name. An assignee is a person (`{ $user, name }`), and in the samples only a name. */
export const assigneeName = ({ data: { assignee } }) => (typeof assignee === "string" ? assignee : (assignee?.name ?? ""));
const isFor = ({ data: { assignee } }, me) => (assignee?.$user ? assignee.$user === me.uid : Boolean(assignee) && assignee === me.name);

export const VIEWS = [
  { id: "all", label: "All Issues", title: "All Issues", Icon: Layers, has: () => true },
  { id: "active", label: "Active", title: "Active Issues", Icon: Contrast, has: ({ data }) => ACTIVE.includes(data.status) },
  { id: "backlog", label: "Backlog", title: "Backlog", Icon: CircleDashed, has: ({ data }) => data.status === "backlog" },
  { id: "mine", label: "My Issues", title: "My Issues", Icon: CircleUser, has: (issue, me) => isFor(issue, me) },
];

/** Whether `issue` is in `scope`, one of the sidebar's views, projects or cycles. `me` is the viewer. */
export function inScope(issue, { kind, id }, me) {
  if (kind === "project") return issue.data.projectId === id;
  if (kind === "cycle") return issue.data.cycleId === id;
  return VIEWS.find((view) => view.id === id).has(issue, me);
}

export const SORTS = [
  { value: "priority", label: "Sort: Priority" },
  { value: "number", label: "Sort: Newest" },
  { value: "updated", label: "Sort: Updated" },
];

const newest = (a, b) => (b.data.number ?? 0) - (a.data.number ?? 0);
const COMPARE = {
  priority: (a, b) => (a.data.priority || 99) - (b.data.priority || 99) || newest(a, b),
  number: newest,
  updated: (a, b) => b.updatedAt.localeCompare(a.updatedAt) || newest(a, b),
};

/** What the toolbar starts with. `null` is any. */
export const NO_FILTERS = { search: "", priority: null, label: null, sort: "priority" };

/** The issues to show, in order. */
export function select(issues, { team, scope, me, filters: { search, priority, label, sort } }) {
  const words = search.trim().toLowerCase();
  const isShown = (issue) => {
    const { teamId, labels = [], identifier, title, description } = issue.data;
    return (
      (team === null || teamId === team) &&
      inScope(issue, scope, me) &&
      (priority === null || priorityOf(issue).id === priority) &&
      (label === null || labels.includes(label)) &&
      [identifier, title, description, assigneeName(issue)].join(" ").toLowerCase().includes(words)
    );
  };
  return issues.filter(isShown).sort(COMPARE[sort]);
}
