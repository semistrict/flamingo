import { useLoad } from "flamingo/react";
import { createFileRoute } from "flamingo/router";
import CircleDot from "flamingo/icons/circle-dot";
import Eye from "flamingo/icons/eye";
import GitPullRequest from "flamingo/icons/git-pull-request";
import Globe from "flamingo/icons/globe";
import { useAccount } from "@/lib/account";
import { useGitHub, type Item } from "@/lib/github";
import { ItemList } from "@/components/items";
import { Problem } from "@/components/problem";

interface Section {
  Icon: typeof CircleDot;
  title: (login: string) => string;
  query: (login: string) => string;
}

/** What GitHub's search answers with. */
interface Found {
  items: Item[];
  total_count: number;
}

const SECTIONS: Section[] = [
  { Icon: Eye, title: () => "Waiting for your review", query: () => "is:open is:pr archived:false review-requested:@me" },
  { Icon: GitPullRequest, title: (login) => `Your pull requests in your repos (${login}/…)`, query: (login) => `is:open is:pr archived:false author:@me user:${login}` },
  { Icon: Globe, title: () => "Your pull requests to other repos", query: (login) => `is:open is:pr archived:false author:@me -user:${login}` },
  { Icon: CircleDot, title: () => "Issues assigned to you", query: () => "is:open is:issue archived:false assignee:@me" },
];

export const Route = createFileRoute("/")({ component: Inbox });

function Inbox() {
  const { login } = useAccount().me;
  const gh = useGitHub();
  const found = useLoad(login, () =>
    Promise.all(SECTIONS.map(({ query }) => gh<Found>(`/search/issues?per_page=30&sort=updated&q=${encodeURIComponent(query(login))}`))),
  );
  if (found.error) return <Problem error={found.error} />;

  return (
    <>
      <h1 className="m-0 text-[22px] font-semibold">Inbox</h1>
      <p className="text-xs text-muted-foreground">{found.loading ? "Searching GitHub…" : "Live from GitHub through Flamingo · notes are private to this database"}</p>
      {SECTIONS.map(({ Icon, title }, index) => {
        const section = found.data?.[index];
        return section && <ItemList key={index} Icon={Icon} title={title(login)} items={section.items} total={section.total_count} />;
      })}
    </>
  );
}
