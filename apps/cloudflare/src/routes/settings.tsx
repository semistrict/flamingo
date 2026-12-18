import { createFileRoute, Link, useLocation } from "@tanstack/react-router";
import { getConsoleState } from "@/server/console-fns.ts";
import {
  ConsoleSettings,
  SETTINGS_TABS,
  type SettingsTab,
} from "@/components/console-settings";
import { buildLoginReturnUrl } from "@/components/console-ux-helpers.ts";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";

const VALID_TABS = new Set<string>(SETTINGS_TABS.map((t) => t.id));

export const Route = createFileRoute("/settings")({
  validateSearch: (search: Record<string, unknown>): { tab?: SettingsTab } => {
    const raw = typeof search.tab === "string" ? search.tab : undefined;
    return raw && VALID_TABS.has(raw) ? { tab: raw as SettingsTab } : {};
  },
  loader: () => getConsoleState(),
  head: () => ({
    meta: [{ title: "Settings — Flamingo Console" }],
  }),
  component: SettingsPage,
});

function SettingsPage() {
  const data = Route.useLoaderData();
  const { tab } = Route.useSearch();
  const location = useLocation();

  if (!data.session || !data.overview) {
    const loginHref = buildLoginReturnUrl("/settings", location.searchStr, { tab });
    return (
      <main className="mx-auto flex min-h-screen max-w-md items-center justify-center px-4">
        <Card className="w-full">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <span aria-hidden="true">🦩</span>
              <span>Sign in required</span>
            </CardTitle>
            <CardDescription>
              Sign in with Bouncer to manage organization, agent, and API key settings.
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-wrap items-center gap-2">
            <Button render={<a href={loginHref} />}>
              Sign in with Bouncer
            </Button>
            <Button variant="outline" render={<Link to="/" />}>
              Back to Home
            </Button>
          </CardContent>
        </Card>
      </main>
    );
  }

  return (
    <ConsoleSettings
      activeTab={tab ?? "connect"}
      origin={data.origin}
      bouncerIssuer={data.bouncerIssuer}
      session={data.session}
      initialOverview={data.overview}
      initialBouncerClients={data.bouncerClients}
      bouncerClientsError={data.bouncerClientsError}
      initialBouncerOrgs={data.bouncerOrgs}
      initialOrgMembers={data.orgMembers}
      initialOrgInvitations={data.orgInvitations}
      initialOrgTheme={data.orgTheme}
    />
  );
}
