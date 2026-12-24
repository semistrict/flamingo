import { createFileRoute, Link, Outlet, useLocation, useParams } from "@tanstack/react-router";
import { getSettingsBaseState } from "@/server/console-fns.ts";
import { useSessionRefresh } from "@/lib/use-session-refresh.ts";
import { ConsoleSettingsShell } from "@/components/console-settings";
import {
  buildLoginReturnUrl,
  resolveSettingsSection,
} from "@/components/console-ux-helpers.ts";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";

export const Route = createFileRoute("/console/settings")({
  loader: () => getSettingsBaseState(),
  head: () => ({
    meta: [{ title: "Settings — Flamingo Console" }],
  }),
  component: SettingsLayoutRoute,
});

function SettingsLayoutRoute() {
  const data = Route.useLoaderData();
  const location = useLocation();
  const params = useParams({ strict: false }) as { section?: string };
  useSessionRefresh(data.signIn.configured && data.session !== null);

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
              {`Sign in with ${data.signIn.name} to manage organization, agent, and API key settings.`}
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

  const activeSection = resolveSettingsSection(params.section) ?? "general";

  return (
    <ConsoleSettingsShell
      activeTab={activeSection}
      origin={data.origin}
      signIn={data.signIn}
      session={data.session}
      initialOverview={data.overview}
    >
      <Outlet />
    </ConsoleSettingsShell>
  );
}
