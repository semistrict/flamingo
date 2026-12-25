import { useState } from "react";
import { Badge, Button, Card, Markdown, RelativeTime, Row, useLoad } from "flamingo/react";
import { useSearch } from "flamingo/router";
import BookOpen from "flamingo/icons/book-open";
import CircleDot from "flamingo/icons/circle-dot";
import GitCommit from "flamingo/icons/git-commit-horizontal";
import GitFork from "flamingo/icons/git-fork";
import GitPullRequest from "flamingo/icons/git-pull-request";
import Plus from "flamingo/icons/plus";
import Star from "flamingo/icons/star";
import { Activity } from "./activity.jsx";
import { useGitHub } from "./github.js";
import { ItemList } from "./items.jsx";
import { NewIssue } from "./new-issue.jsx";
import { PinButton } from "./pins.jsx";
import { Problem } from "./problem.jsx";

export function Repository() {
  const { name } = useSearch({ from: "/repository" });
  const gh = useGitHub();
  const { data, error, reload } = useLoad(name, async () => {
    const [repo, readme, commits, pulls, issues] = await Promise.all([
      gh(`/repos/${name}`),
      // What a repository lacks, or the token may not read, is left out.
      gh(`/repos/${name}/readme`, { headers: { Accept: "application/vnd.github.raw+json" } }).catch(() => ""),
      gh(`/repos/${name}/commits?per_page=8`).catch(() => []),
      gh(`/repos/${name}/pulls?state=open&per_page=10`).catch(() => []),
      gh(`/repos/${name}/issues?state=open&per_page=20`).catch(() => []),
    ]);
    return { repo, readme, commits, pulls, issues: issues.filter((issue) => !issue.pull_request) };
  });
  const [filing, setFiling] = useState(false);
  if (error) return <Problem error={error} />;
  if (!data) return <><h1>{name}</h1><p className="fl-muted">Loading…</p></>;

  return (
    <>
      <Header repo={data.repo} onNewIssue={() => setFiling(true)} />
      <Activity repo={name} />
      <div className="two-columns">
        <ItemList Icon={GitPullRequest} title="Open pull requests" items={data.pulls} repo={name} />
        <ItemList Icon={CircleDot} title="Open issues" items={data.issues} repo={name} />
      </div>
      <h2>
        <GitCommit /> Recent commits
      </h2>
      <Commits commits={data.commits} />
      {data.readme && <Readme repo={name}>{data.readme}</Readme>}
      {filing && <NewIssue repo={name} onCreated={reload} onClose={() => setFiling(false)} />}
    </>
  );
}

function Header({ repo, onNewIssue }) {
  return (
    <Row between style={{ alignItems: "flex-start" }}>
      <div>
        <h1>
          <a href={repo.html_url}>{repo.full_name}</a>
        </h1>
        <p className="fl-muted">{repo.description}</p>
        <Row className="fl-muted">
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

function Commits({ commits }) {
  return (
    <Card className="rows">
      {commits.map(({ sha, html_url: url, commit }) => (
        <article key={sha}>
          <a className="item-title" href={url}>
            {commit.message.split("\n")[0]}
          </a>
          <Row gap="xs">
            <Badge variant="secondary">{sha.slice(0, 7)}</Badge>
            {commit.author?.name && <Badge variant="secondary">{commit.author.name}</Badge>}
            <Badge variant="secondary">
              <RelativeTime at={(commit.author ?? commit.committer).date} />
            </Badge>
          </Row>
        </article>
      ))}
      {commits.length === 0 && <p className="fl-muted">No commits</p>}
    </Card>
  );
}

function Readme({ repo, children }) {
  // Links to the repository's own files lead to GitHub.
  const link = ({ href, children }) => <a href={new URL(href, `https://github.com/${repo}/blob/HEAD/README.md`).href}>{children}</a>;
  return (
    <>
      <h2>
        <BookOpen /> README
      </h2>
      <Card>
        <Markdown components={{ a: link }}>{children}</Markdown>
      </Card>
    </>
  );
}
