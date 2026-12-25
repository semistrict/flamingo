import { createRootRoute, createRoute, createRouter, Outlet, RouterProvider } from "flamingo/router";
import { AccountContext, useLoadAccount } from "./account.js";
import { Inbox } from "./inbox.jsx";
import { Problem } from "./problem.jsx";
import { Repository } from "./repository.jsx";
import { Sidebar } from "./sidebar.jsx";
import "./app.css";

const root = createRootRoute({ component: Desk });
const pages = [
  createRoute({ getParentRoute: () => root, path: "/", component: Inbox }),
  // /repository?name=owner/repo. In the path, a repository called "three.js" would be taken for a file.
  createRoute({
    getParentRoute: () => root,
    path: "/repository",
    validateSearch: ({ name }) => ({ name: String(name ?? "") }),
    // Another repository starts afresh.
    remountDeps: ({ search }) => search,
    component: Repository,
  }),
];
const router = createRouter({ routeTree: root.addChildren(pages) });

export default function App() {
  return <RouterProvider router={router} />;
}

function Desk() {
  const account = useLoadAccount();
  return (
    <div className="desk">
      <title>GitHub Desk</title>
      <Sidebar account={account} />
      <main>
        {account.loading && <p className="muted">Connecting…</p>}
        {account.error && <Problem title="Could not reach GitHub" error={account.error} />}
        {account.data && (
          <AccountContext value={account.data}>
            <Outlet />
          </AccountContext>
        )}
      </main>
    </div>
  );
}
