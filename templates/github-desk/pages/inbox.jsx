import { useLoad } from "flamingo/react";
import CircleDot from "flamingo/icons/circle-dot";
import Eye from "flamingo/icons/eye";
import GitPullRequest from "flamingo/icons/git-pull-request";
import Globe from "flamingo/icons/globe";
import { useAccount } from "./account.js";
import { useGitHub } from "./github.js";
import { ItemList } from "./items.jsx";
import { Problem } from "./problem.jsx";

const SECTIONS = [
  { Icon: Eye, title: () => "Waiting for your review", query: () => "is:open is:pr archived:false review-requested:@me" },
  { Icon: GitPullRequest, title: (login) => `Your pull requests in your repos (${login}/…)`, query: (login) => `is:open is:pr archived:false author:@me user:${login}` },
  { Icon: Globe, title: () => "Your pull requests to other repos", query: (login) => `is:open is:pr archived:false author:@me -user:${login}` },
  { Icon: CircleDot, title: () => "Issues assigned to you", query: () => "is:open is:issue archived:false assignee:@me" },
];

export function Inbox() {
  const { login } = useAccount().me;
  const gh = useGitHub();
  const found = useLoad(login, () =>
    Promise.all(SECTIONS.map(({ query }) => gh(`/search/issues?per_page=30&sort=updated&q=${encodeURIComponent(query(login))}`))),
  );
  if (found.error) return <Problem error={found.error} />;

  return (
    <>
      <h1>Inbox</h1>
      <p className="fl-muted">{found.loading ? "Searching GitHub…" : "Live from GitHub through Flamingo · notes are private to this database"}</p>
      {found.data?.map(({ items = [], total_count: total }, index) => (
        <ItemList key={index} Icon={SECTIONS[index].Icon} title={SECTIONS[index].title(login)} items={items} total={total} />
      ))}
    </>
  );
}
