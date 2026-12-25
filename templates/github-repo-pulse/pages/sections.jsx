// The tabs: which part of the activity each one lists, and its columns. A column sorts, searches and exports
// by its value; `cell` is what it shows instead.
import { Badge } from "flamingo/react";

/** A column that shows `show(item)`. */
const column = (header, accessorKey, show, more) => ({ header, accessorKey, cell: show && (({ row }) => show(row.original)), ...more });

const number = column("#", "number", (item) => <code>#{item.number}</code>);
const author = column("Author", "author", (item) => <code>@{item.author}</code>, { filter: true });
const updated = column("Updated", "updatedAt");

const link = (header, field) =>
  column(header, field, (item) => (
    <a className="title" href={item.url}>
      {item[field]}
    </a>
  ));

const toneOf = (label) => (/bug|security/i.test(label) ? "destructive" : /perf|enhancement|rpc/i.test(label) ? "info" : "secondary");

const labels = {
  id: "labels",
  header: "Labels",
  accessorFn: (item) => item.labels.join(", "),
  cell: ({ row }) => (
    <span className="labels">
      {row.original.labels.slice(0, 4).map((label) => (
        <Badge key={label} variant={toneOf(label)}>
          {label}
        </Badge>
      ))}
    </span>
  ),
};

/** A column with one of two words, to choose between above the table. */
const either = (header, wordOf, variants) => ({
  id: header,
  header,
  accessorFn: wordOf,
  filter: true,
  cell: ({ getValue }) => <Badge variant={variants[getValue()]}>{getValue()}</Badge>,
});

export const SECTIONS = [
  {
    label: "Pull requests",
    list: "pulls",
    empty: "No open pull requests",
    columns: [number, link("Pull request", "title"), author, labels, either("State", (pull) => (pull.draft ? "Draft" : "Ready"), { Draft: "secondary", Ready: "success" }), updated],
  },
  {
    label: "Issues",
    list: "issues",
    empty: "No open issues",
    columns: [number, link("Issue", "title"), author, labels, column("Comments", "comments"), updated],
  },
  {
    label: "Releases",
    list: "releases",
    empty: "No releases",
    columns: [
      column("Tag", "tagName", (release) => <code>{release.tagName}</code>),
      link("Release", "name"),
      author,
      either("Channel", (release) => (release.prerelease ? "Pre-release" : "Stable"), { "Pre-release": "warning", Stable: "success" }),
      column("Published", "publishedAt"),
    ],
  },
];
