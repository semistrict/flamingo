import { useLoad, useLocation } from "flamingo/react";
import { useGitHub } from "./github.js";
import { Inbox } from "./inbox.jsx";
import { Problem } from "./problem.jsx";
import { Repository } from "./repository.jsx";
import { Sidebar } from "./sidebar.jsx";
import "./app.css";

export default function App() {
  const gh = useGitHub();
  const account = useLoad("account", async () => {
    const [me, repos] = await Promise.all([gh("/user"), gh("/user/repos?sort=pushed&per_page=100")]);
    return { me, repos };
  });
  // The address is #/ for the inbox, and #/repo/owner/name for a repository.
  const repo = /^#\/repo\/([^/]+\/[^/]+)$/.exec(decodeURIComponent(useLocation().hash))?.[1];

  return (
    <div className="desk">
      <title>GitHub Desk</title>
      <Sidebar account={account} current={repo} />
      <main>
        {account.loading && <p className="muted">Connecting…</p>}
        {account.error && <Problem title="Could not reach GitHub" error={account.error} />}
        {account.data && (repo ? <Repository key={repo} name={repo} /> : <Inbox login={account.data.me.login} />)}
      </main>
    </div>
  );
}
