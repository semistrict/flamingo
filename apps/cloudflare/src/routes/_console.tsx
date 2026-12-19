import { createFileRoute, Link, Outlet, useLocation, useMatch, useParams } from "@tanstack/react-router";
import { getHomeState } from "@/server/console-fns.ts";
import { LandingView } from "@/components/landing-view";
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

export const Route = createFileRoute("/_console")({
  validateSearch: validateWorkspaceSearch,
  loader: () => getHomeState(),
  head: ({ loaderData }) => ({
    meta: [
      {
        title: loaderData?.session
          ? "Flamingo Console"
          : "Flamingo — Agent-Native Backend-as-a-Service",
      },
    ],
  }),
  component: ConsoleWorkspaceLayout,
});

function ConsoleWorkspaceLayout() {
  const data = Route.useLoaderData();
  const search = Route.useSearch();
  const location = useLocation();
  const params = useParams({ strict: false }) as { folderId?: string };
  const inboxMatch = useMatch({ from: "/_console/inbox", shouldThrow: false });
  const initialInbox = inboxMatch?.loaderData ?? null;

  if (!data.session || !data.overview) {
    if (location.pathname === "/") {
      return <LandingView origin={data.origin} bouncerIssuer={data.bouncerIssuer} />;
    }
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
              Sign in with Bouncer to view your workspace, inbox, and databases.
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-wrap items-center gap-2">
            <Button render={<a href={loginHref} />}>Sign in with Bouncer</Button>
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
