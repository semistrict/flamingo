// The columns of each list. A column sorts, searches and exports by its value; `cell` is what it shows instead.
import { Badge } from "flamingo/react";
import type { DataTableColumn } from "flamingo/table";
import type { Issue, PullRequest, Release } from "@/lib/activity";

export const PULLS: DataTableColumn<PullRequest>[] = [
  number(),
  title("Pull request"),
  author(),
  labels(),
  {
    id: "State",
    header: "State",
    accessorFn: ({ draft }) => (draft ? "Draft" : "Ready"),
    filter: true,
    cell: ({ row }) => (row.original.draft ? <Badge variant="secondary">Draft</Badge> : <Badge variant="success">Ready</Badge>),
  },
  { accessorKey: "updatedAt", header: "Updated" },
];

export const ISSUES: DataTableColumn<Issue>[] = [
  number(),
  title("Issue"),
  author(),
  labels(),
  { accessorKey: "comments", header: "Comments" },
  { accessorKey: "updatedAt", header: "Updated" },
];

export const RELEASES: DataTableColumn<Release>[] = [
  { accessorKey: "tagName", header: "Tag", cell: ({ row }) => <code>{row.original.tagName}</code> },
  { accessorKey: "name", header: "Release", cell: ({ row }) => <Title href={row.original.url}>{row.original.name}</Title> },
  author(),
  {
    id: "Channel",
    header: "Channel",
    accessorFn: ({ prerelease }) => (prerelease ? "Pre-release" : "Stable"),
    filter: true,
    cell: ({ row }) => (row.original.prerelease ? <Badge variant="warning">Pre-release</Badge> : <Badge variant="success">Stable</Badge>),
  },
  { accessorKey: "publishedAt", header: "Published" },
];

/* What several lists have. */

function number(): DataTableColumn<PullRequest | Issue> {
  return { accessorKey: "number", header: "#", cell: ({ row }) => <code>#{row.original.number}</code> };
}

function title(header: string): DataTableColumn<PullRequest | Issue> {
  return { accessorKey: "title", header, cell: ({ row }) => <Title href={row.original.url}>{row.original.title}</Title> };
}

function author(): DataTableColumn<PullRequest | Issue | Release> {
  return { accessorKey: "author", header: "Author", filter: true, cell: ({ row }) => <code>@{row.original.author}</code> };
}

function labels(): DataTableColumn<PullRequest | Issue> {
  return {
    id: "labels",
    header: "Labels",
    accessorFn: ({ labels }) => labels.join(", "),
    cell: ({ row }) => (
      <span className="inline-flex flex-wrap gap-1">
        {row.original.labels.slice(0, 4).map((label) => (
          <Badge key={label} variant={toneOf(label)}>
            {label}
          </Badge>
        ))}
      </span>
    ),
  };
}

const toneOf = (label: string) => (/bug|security/i.test(label) ? "destructive" : /perf|enhancement|rpc/i.test(label) ? "info" : "secondary");

function Title({ href, children }: { href: string; children: string }) {
  return (
    <a href={href} className="font-medium text-inherit no-underline hover:text-primary hover:underline">
      {children}
    </a>
  );
}
