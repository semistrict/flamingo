import { useLoad } from "flamingo/react";
import { useGitHub } from "./github.js";
import { ItemList } from "./items.jsx";
import { Problem } from "./problem.jsx";

const SECTIONS = [
  { title: () => "👀 Waiting for your review", query: () => "is:open is:pr archived:false review-requested:@me" },
  { title: (login) => `🏠 Your pull requests in your repos (${login}/…)`, query: (login) => `is:open is:pr archived:false author:@me user:${login}` },
  { title: () => "🌍 Your pull requests to other repos", query: (login) => `is:open is:pr archived:false author:@me -user:${login}` },
  { title: () => "🎯 Issues assigned to you", query: () => "is:open is:issue archived:false assignee:@me" },
];

export function Inbox({ login }) {
  const gh = useGitHub();
  const found = useLoad(login, () =>
    Promise.all(SECTIONS.map(({ query }) => gh(`/search/issues?per_page=30&sort=updated&q=${encodeURIComponent(query(login))}`))),
  );
  if (found.error) return <Problem error={found.error} />;

  return (
    <>
      <h1>Inbox</h1>
      <p className="muted">{found.loading ? "Searching GitHub…" : "Live from GitHub through Flamingo · notes are private to this database"}</p>
      {found.data?.map(({ items = [], total_count: total }, index) => (
        <ItemList key={index} title={SECTIONS[index].title(login)} items={items} total={total} />
      ))}
    </>
  );
}
