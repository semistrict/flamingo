// What an issue can be, and which issues a view shows, in what order.
import type { LiveRecord, useViewer } from "flamingo/react";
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
import type { Person, Status } from "@/bindings/tracker";

export type Priority = 0 | 1 | 2 | 3 | 4;

export type Issue = LiveRecord<{
  /** "ENG-104" */
  identifier: string;
  number: number;
  teamId: string;
  title: string;
  description?: string;
  status: Status;
  priority?: Priority;
  /** A person, or in the samples only a name. */
  assignee?: Person | string | null;
  estimate?: number | null;
  /** IDs, "" for none. */
  projectId?: string;
  cycleId?: string;
  labels?: string[];
}>;

export type Viewer = ReturnType<typeof useViewer>;

type Icon = typeof Circle;

/** A status or a priority, and how it looks. */
export interface Choice<Id> {
  id: Id;
  label: string;
  Icon: Icon;
  color: string;
}

export const STATUSES: Choice<Status>[] = [
  { id: "in_progress", label: "In Progress", Icon: Contrast, color: "var(--warning)" },
  { id: "in_review", label: "In Review", Icon: CircleEllipsis, color: "var(--chart-4)" },
  { id: "todo", label: "Todo", Icon: Circle, color: "var(--muted-foreground)" },
  { id: "backlog", label: "Backlog", Icon: CircleDashed, color: "var(--muted-foreground)" },
  { id: "done", label: "Done", Icon: CircleCheck, color: "var(--success)" },
  { id: "canceled", label: "Canceled", Icon: CircleX, color: "var(--destructive)" },
];
/** The way of an issue: the board's columns, and what a click on its status goes through. */
export const WORKFLOW: Status[] = ["backlog", "todo", "in_progress", "in_review", "done"];

export const PRIORITIES: Choice<Priority>[] = [
  { id: 1, label: "Urgent", Icon: CircleAlert, color: "var(--destructive)" },
  { id: 2, label: "High", Icon: SignalHigh, color: "var(--warning)" },
  { id: 3, label: "Medium", Icon: SignalMedium, color: "var(--chart-3)" },
  { id: 4, label: "Low", Icon: SignalLow, color: "var(--muted-foreground)" },
  { id: 0, label: "No priority", Icon: Ellipsis, color: "var(--muted-foreground)" },
];

export const statusOf = ({ data }: Issue) => STATUSES.find(({ id }) => id === data.status)!;
export const priorityOf = ({ data }: Issue) => PRIORITIES.find(({ id }) => id === (data.priority ?? 0))!;

export const nextStatus = (issue: Issue) => WORKFLOW[(WORKFLOW.indexOf(issue.data.status) + 1) % WORKFLOW.length]!;
export const nextPriority = (issue: Issue) => PRIORITIES[(PRIORITIES.indexOf(priorityOf(issue)) + 1) % PRIORITIES.length]!.id;

const ACTIVE: Status[] = ["todo", "in_progress", "in_review"];

/** Who an issue is for, by name. */
export const assigneeName = ({ data: { assignee } }: Issue) => (typeof assignee === "string" ? assignee : (assignee?.name ?? ""));
const isFor = ({ data: { assignee } }: Issue, me: Viewer) => (typeof assignee === "string" ? assignee === me.name : assignee != null && assignee.$user === me.uid);

interface View {
  id: string;
  label: string;
  title: string;
  Icon: Icon;
  has(issue: Issue, me: Viewer): boolean;
}

export const VIEWS: View[] = [
  { id: "all", label: "All Issues", title: "All Issues", Icon: Layers, has: () => true },
  { id: "active", label: "Active", title: "Active Issues", Icon: Contrast, has: ({ data }) => ACTIVE.includes(data.status) },
  { id: "backlog", label: "Backlog", title: "Backlog", Icon: CircleDashed, has: ({ data }) => data.status === "backlog" },
  { id: "mine", label: "My Issues", title: "My Issues", Icon: CircleUser, has: isFor },
];

/** One of the sidebar's views, projects or cycles. */
export interface Scope {
  kind: "view" | "project" | "cycle";
  id: string;
}

export function inScope(issue: Issue, { kind, id }: Scope, me: Viewer): boolean {
  if (kind === "project") return issue.data.projectId === id;
  if (kind === "cycle") return issue.data.cycleId === id;
  return VIEWS.some((view) => view.id === id && view.has(issue, me));
}

export type Sort = "priority" | "number" | "updated";

export const SORTS: { value: Sort; label: string }[] = [
  { value: "priority", label: "Sort: Priority" },
  { value: "number", label: "Sort: Newest" },
  { value: "updated", label: "Sort: Updated" },
];

const newest = (a: Issue, b: Issue) => b.data.number - a.data.number;
const COMPARE: Record<Sort, (a: Issue, b: Issue) => number> = {
  priority: (a, b) => (a.data.priority || 99) - (b.data.priority || 99) || newest(a, b),
  number: newest,
  updated: (a, b) => b.updatedAt.localeCompare(a.updatedAt) || newest(a, b),
};

/** What the toolbar narrows the issues to. `null` is any. */
export interface Filters {
  search: string;
  priority: Priority | null;
  /** The ID of one. */
  label: string | null;
  sort: Sort;
}

export const NO_FILTERS: Filters = { search: "", priority: null, label: null, sort: "priority" };

interface Selection {
  /** The ID of one, or `null` for all. */
  team: string | null;
  scope: Scope;
  me: Viewer;
  filters: Filters;
}

/** The issues to show, in order. */
export function select(issues: readonly Issue[], { team, scope, me, filters: { search, priority, label, sort } }: Selection): Issue[] {
  const words = search.trim().toLowerCase();
  const isShown = (issue: Issue) => {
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
