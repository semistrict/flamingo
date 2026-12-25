import { createFileRoute, Link, Outlet, useLocation, useMatch, useParams } from "@tanstack/react-router";
import { getHomeState } from "@/server/console-fns.ts";
import { useSessionRefresh } from "@/lib/use-session-refresh.ts";
import { ConsoleHome, type ActiveSelection } from "@/components/console-home";
import {
  buildLoginReturnUrl,
  normalizeDatabaseSort,
  parseDatabaseFilters,
  resolveWorkspaceViewFromPath,
  validateWorkspaceSearch,
} from "@/components/console-ux-helpers.ts";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";

export const Route = createFileRoute("/console/_workspace")({
  validateSearch: validateWorkspaceSearch,
  loader: () => getHomeState(),
  head: () => ({
    meta: [{ title: "Flamingo Console" }],
  }),
  component: ConsoleWorkspaceLayout,
});

function ConsoleWorkspaceLayout() {
  const data = Route.useLoaderData();
  const search = Route.useSearch();
  const location = useLocation();
  const params = useParams({ strict: false }) as { folderId?: string };
  useSessionRefresh(data.signIn.configured && data.session !== null);
  const inboxMatch = useMatch({ from: "/console/_workspace/inbox", shouldThrow: false });
  const initialInbox = inboxMatch?.loaderData ?? null;

  if (!data.session || !data.overview) {
    const loginHref = buildLoginReturnUrl(location.pathname, location.searchStr);
    return (
      <main className="mx-auto flex min-h-screen max-w-md items-center justify-center px-4">
        <Card className="w-full">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <span aria-hidden="true">🦩</span>
              <span>Sign in required</span>
            </CardTitle>
            <CardDescription>
              {`Sign in with ${data.signIn.name} to view your workspace, inbox, and sites.`}
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-wrap items-center gap-2">
            <Button render={<a href={loginHref} />}>{`Sign in with ${data.signIn.name}`}</Button>
            <Button variant="outline" render={<Link to="/" />}>
              Back to Home
            </Button>
          </CardContent>
        </Card>
      </main>
    );
  }

  const selection: ActiveSelection = params.folderId
    ? { kind: "folder", folderId: params.folderId }
    : { kind: "magic", view: resolveWorkspaceViewFromPath(location.pathname) };

  return (
    <>
      <ConsoleHome
        initialOverview={data.overview}
        templates={data.templates}
        initialInbox={initialInbox}
        currentUserId={data.session.userId}
        sessionId={data.session.sessionId}
        impersonating={data.session.impersonating}
        selection={selection}
        searchQuery={search.q}
        sort={normalizeDatabaseSort(search.sort)}
        activeFilters={parseDatabaseFilters(search.filter)}
      />
      <Outlet />
    </>
  );
}
