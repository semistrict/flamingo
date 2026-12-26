import { useState, type ComponentProps } from "react";
import { Badge, Button, Card, Markdown, RelativeTime, Row, useLoad } from "flamingo/react";
import { createFileRoute } from "flamingo/router";
import BookOpen from "flamingo/icons/book-open";
import CircleDot from "flamingo/icons/circle-dot";
import GitCommit from "flamingo/icons/git-commit-horizontal";
import GitFork from "flamingo/icons/git-fork";
import GitPullRequest from "flamingo/icons/git-pull-request";
import Plus from "flamingo/icons/plus";
import Star from "flamingo/icons/star";
import { Activity } from "@/components/activity";
import { Heading } from "@/components/heading";
import { useGitHub, type Commit, type Item, type Repo } from "@/lib/github";
import { ItemList } from "@/components/items";
import { NewIssue } from "@/components/new-issue";
import { PinButton } from "@/components/pins";
import { Problem } from "@/components/problem";
import { RowOf, Rows, TitleLink } from "@/components/rows";

// /repository?name=owner/repo. As a parameter in the path, a repository called "three.js" would be taken for a file.
export const Route = createFileRoute("/repository")({
  validateSearch: ({ name }) => ({ name: String(name ?? "") }),
  // Another repository starts afresh.
  remountDeps: ({ search }) => search,
  component: Repository,
});

function Repository() {
  const { name } = Route.useSearch();
  const gh = useGitHub();
  const { data, error, reload } = useLoad(name, async () => {
    const [repo, readme, commits, pulls, issues] = await Promise.all([
      gh<Repo>(`/repos/${name}`),
      // What a repository lacks, or the token may not read, is left out.
      gh<string>(`/repos/${name}/readme`, { headers: { Accept: "application/vnd.github.raw+json" } }).catch(() => ""),
      gh<Commit[]>(`/repos/${name}/commits?per_page=8`).catch(() => []),
      gh<Item[]>(`/repos/${name}/pulls?state=open&per_page=10`).catch(() => []),
      gh<Item[]>(`/repos/${name}/issues?state=open&per_page=20`).catch(() => []),
    ]);
    return { repo, readme, commits, pulls, issues: issues.filter((issue) => !issue.pull_request) };
  });
  const [filing, setFiling] = useState(false);
  if (error) return <Problem error={error} />;
  if (!data) {
    return (
      <>
        <h1 className="m-0 text-[22px] font-semibold">{name}</h1>
        <p className="text-muted-foreground">Loading…</p>
      </>
    );
  }

  return (
    <>
      <Header repo={data.repo} onNewIssue={() => setFiling(true)} />
      <Activity repo={name} />
      <div className="grid gap-x-4 md:grid-cols-2">
        <ItemList Icon={GitPullRequest} title="Open pull requests" items={data.pulls} repo={name} />
        <ItemList Icon={CircleDot} title="Open issues" items={data.issues} repo={name} />
      </div>
      <Heading>
        <GitCommit /> Recent commits
      </Heading>
      <Commits commits={data.commits} />
      {data.readme && <Readme repo={name}>{data.readme}</Readme>}
      {filing && <NewIssue repo={name} onCreated={reload} onClose={() => setFiling(false)} />}
    </>
  );
}

function Header({ repo, onNewIssue }: { repo: Repo; onNewIssue: () => void }) {
  return (
    <Row between className="items-start">
      <div>
        <h1 className="m-0 text-[22px] font-semibold">
          <a href={repo.html_url} className="text-inherit no-underline">
            {repo.full_name}
          </a>
        </h1>
        <p className="text-muted-foreground">{repo.description}</p>
        <Row className="text-muted-foreground">
          <span>
            <Star /> {repo.stargazers_count}
          </span>
          <span>
            <GitFork /> {repo.forks_count}
          </span>
          {repo.language && <span>{repo.language}</span>}
          {repo.private && <Badge>private</Badge>}
          <span>
            pushed <RelativeTime at={repo.pushed_at} />
          </span>
        </Row>
      </div>
      <Row gap="sm">
        <PinButton repo={repo.full_name} />
        <Button onClick={onNewIssue}>
          <Plus />
          New issue
        </Button>
      </Row>
    </Row>
  );
}

function Commits({ commits }: { commits: Commit[] }) {
  return (
    <Rows none="No commits">
      {commits.map(({ sha, html_url: url, commit }) => (
        <RowOf key={sha}>
          <TitleLink href={url}>{commit.message.split("\n")[0]}</TitleLink>
          <Row gap="xs">
            <Badge variant="secondary">{sha.slice(0, 7)}</Badge>
            {commit.author?.name && <Badge variant="secondary">{commit.author.name}</Badge>}
            <Badge variant="secondary">
              <RelativeTime at={(commit.author ?? commit.committer).date} />
            </Badge>
          </Row>
        </RowOf>
      ))}
    </Rows>
  );
}

function Readme({ repo, children }: { repo: string; children: string }) {
  // Links to the repository's own files lead to GitHub.
  const link = ({ href = "", children }: ComponentProps<"a">) => <a href={new URL(href, `https://github.com/${repo}/blob/HEAD/README.md`).href}>{children}</a>;
  return (
    <>
      <Heading>
        <BookOpen /> README
      </Heading>
      <Card>
        <Markdown components={{ a: link }}>{children}</Markdown>
      </Card>
    </>
  );
}
