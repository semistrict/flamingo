import { Badge, Card, Markdown, RelativeTime, Row, useLoad } from "flamingo/react";
import { Activity } from "./activity.jsx";
import { useGitHub } from "./github.js";
import { ItemList } from "./items.jsx";
import { NewIssue } from "./new-issue.jsx";
import { PinButton } from "./pins.jsx";
import { Problem } from "./problem.jsx";

export function Repository({ name }) {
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
  if (error) return <Problem error={error} />;
  if (!data) return <><h1>{name}</h1><p className="muted">Loading…</p></>;

  return (
    <>
      <Header repo={data.repo} />
      <Activity repo={name} />
      <div className="two-columns">
        <ItemList title="⇄ Open pull requests" items={data.pulls} repo={name} />
        <ItemList title="◎ Open issues" items={data.issues} repo={name} />
      </div>
      <h2>✍️ New issue</h2>
      <NewIssue repo={name} onCreated={reload} />
      <h2>🕒 Recent commits</h2>
      <Commits commits={data.commits} />
      {data.readme && <Readme repo={name}>{data.readme}</Readme>}
    </>
  );
}

function Header({ repo }) {
  return (
    <Row between style={{ alignItems: "flex-start" }}>
      <div>
        <h1>
          <a href={repo.html_url}>{repo.full_name}</a>
        </h1>
        <p className="muted">{repo.description}</p>
        <Row className="muted">
          <span>★ {repo.stargazers_count}</span>
          <span>⑂ {repo.forks_count}</span>
          {repo.language && <span>{repo.language}</span>}
          {repo.private && <Badge variant="primary">private</Badge>}
          <span>
            pushed <RelativeTime at={repo.pushed_at} />
          </span>
        </Row>
      </div>
      <PinButton repo={repo.full_name} />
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
            <Badge>{sha.slice(0, 7)}</Badge>
            {commit.author?.name && <Badge>{commit.author.name}</Badge>}
            <Badge>
              <RelativeTime at={(commit.author ?? commit.committer).date} />
            </Badge>
          </Row>
        </article>
      ))}
      {commits.length === 0 && <p className="muted">No commits</p>}
    </Card>
  );
}

function Readme({ repo, children }) {
  // Links to the repository's own files lead to GitHub.
  const link = ({ href, children }) => <a href={new URL(href, `https://github.com/${repo}/blob/HEAD/README.md`).href}>{children}</a>;
  return (
    <>
      <h2>📖 README</h2>
      <Card>
        <Markdown components={{ a: link }}>{children}</Markdown>
      </Card>
    </>
  );
}
