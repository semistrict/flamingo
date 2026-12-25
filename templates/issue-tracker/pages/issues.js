// What an issue can be, and which issues a view shows, in what order.

export const STATUSES = [
  { id: "in_progress", label: "In Progress", symbol: "◐", color: "var(--warning)" },
  { id: "in_review", label: "In Review", symbol: "◔", color: "var(--chart-4)" },
  { id: "todo", label: "Todo", symbol: "○", color: "var(--muted-foreground)" },
  { id: "backlog", label: "Backlog", symbol: "◌", color: "var(--muted-foreground)" },
  { id: "done", label: "Done", symbol: "●", color: "var(--success)" },
  { id: "canceled", label: "Canceled", symbol: "⊘", color: "var(--destructive)" },
];
/** The way of an issue: the board's columns, and what a click on its status goes through. */
export const WORKFLOW = ["backlog", "todo", "in_progress", "in_review", "done"];

export const PRIORITIES = [
  { id: 1, label: "Urgent", symbol: "▲", color: "var(--destructive)" },
  { id: 2, label: "High", symbol: "▮▮▮", color: "var(--warning)" },
  { id: 3, label: "Medium", symbol: "▮▮", color: "var(--chart-3)" },
  { id: 4, label: "Low", symbol: "▮", color: "var(--muted-foreground)" },
  { id: 0, label: "No priority", symbol: "—", color: "var(--muted-foreground)" },
];

export const statusOf = ({ data }) => STATUSES.find(({ id }) => id === data.status) ?? STATUSES.find(({ id }) => id === "todo");
export const priorityOf = ({ data }) => PRIORITIES.find(({ id }) => id === (data.priority ?? 0)) ?? PRIORITIES.at(-1);

export const nextStatus = (issue) => WORKFLOW[(WORKFLOW.indexOf(issue.data.status) + 1) % WORKFLOW.length];
export const nextPriority = (issue) => PRIORITIES[(PRIORITIES.indexOf(priorityOf(issue)) + 1) % PRIORITIES.length].id;

const ACTIVE = ["todo", "in_progress", "in_review"];
const isFor = ({ data }, name) => name !== "" && (data.assignee ?? "").toLowerCase() === name.toLowerCase();

export const VIEWS = [
  { id: "all", label: "All Issues", title: "All Issues", icon: "☰", has: () => true },
  { id: "active", label: "Active", title: "Active Issues", icon: "◐", has: ({ data }) => ACTIVE.includes(data.status) },
  { id: "backlog", label: "Backlog", title: "Backlog", icon: "◌", has: ({ data }) => data.status === "backlog" },
  { id: "mine", label: "My Issues", title: "My Issues", icon: "◎", has: (issue, me) => isFor(issue, me) },
];

/** Whether `issue` is in `scope`, one of the sidebar's views, projects or cycles. `me` is the viewer's name. */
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
    const { teamId, labels = [], identifier, title, description, assignee } = issue.data;
    return (
      (team === null || teamId === team) &&
      inScope(issue, scope, me) &&
      (priority === null || priorityOf(issue).id === priority) &&
      (label === null || labels.includes(label)) &&
      [identifier, title, description, assignee].join(" ").toLowerCase().includes(words)
    );
  };
  return issues.filter(isShown).sort(COMPARE[sort]);
}

export function initials(name) {
  const words = name?.trim() ? name.trim().split(/\s+/) : ["?"];
  return words.slice(0, 2).map((word) => word[0].toUpperCase()).join("");
}
