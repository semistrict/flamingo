import { createFileRoute } from "@tanstack/react-router";
import { getConsoleState } from "@/server/console-fns.ts";
import { LandingView } from "@/components/landing-view";
import { ConsoleDashboard } from "@/components/console-dashboard";

export const Route = createFileRoute("/")({
  loader: () => getConsoleState(),
  head: ({ loaderData }) => ({
    meta: [
      {
        title: loaderData?.session
          ? "Flamingo Console"
          : "Flamingo — Agent-Native Backend-as-a-Service",
      },
    ],
  }),
  component: HomePage,
});

function HomePage() {
  const data = Route.useLoaderData();

  if (!data.session || !data.overview) {
    return <LandingView origin={data.origin} bouncerIssuer={data.bouncerIssuer} />;
  }

  return (
    <ConsoleDashboard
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
