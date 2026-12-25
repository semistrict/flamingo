// The tabs: which part of the activity each one lists, and what is in its columns.
import { Badge } from "flamingo/react";

export const day = (iso) => new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" });

const number = (item) => <code>#{item.number}</code>;
const author = (item) => <code>@{item.author}</code>;
const updated = (item) => <code>{day(item.updatedAt)}</code>;

const link = (item) => (
  <a className="title" href={item.url}>
    {item.title ?? item.name}
  </a>
);

const labels = (item) => (
  <span className="labels">
    {item.labels.slice(0, 4).map((label) => (
      <Badge key={label} variant={/bug|security/i.test(label) ? "destructive" : /perf|enhancement|rpc/i.test(label) ? "info" : "neutral"}>
        {label}
      </Badge>
    ))}
  </span>
);

export const SECTIONS = [
  {
    label: "Open PRs",
    list: "pulls",
    empty: "No open pull requests",
    columns: {
      "#": number,
      "Pull Request": link,
      Author: author,
      Labels: labels,
      State: (pull) => (pull.draft ? <Badge>Draft</Badge> : <Badge variant="success">Open</Badge>),
      Updated: updated,
    },
  },
  {
    label: "Triage Issues",
    list: "issues",
    empty: "No open issues",
    columns: {
      "#": number,
      Issue: link,
      Author: author,
      Labels: labels,
      Comments: (issue) => <code>{issue.comments}</code>,
      Updated: updated,
    },
  },
  {
    label: "Releases",
    list: "releases",
    empty: "No releases",
    columns: {
      Tag: (release) => <code>{release.tagName}</code>,
      Release: link,
      Author: author,
      Channel: (release) => (release.prerelease ? <Badge variant="warning">Pre-release</Badge> : <Badge variant="success">Stable</Badge>),
      Published: (release) => <code>{day(release.publishedAt)}</code>,
    },
  },
];
