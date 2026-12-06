import { createFileRoute } from "@tanstack/react-router";
import { getHomeState } from "@/server/console-fns.ts";
import { LandingView } from "@/components/landing-view";
import { ConsoleHome } from "@/components/console-home";

export const Route = createFileRoute("/")({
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
  component: HomePage,
});

function HomePage() {
  const data = Route.useLoaderData();

  if (!data.session || !data.overview) {
    return <LandingView origin={data.origin} bouncerIssuer={data.bouncerIssuer} />;
  }

  return <ConsoleHome initialOverview={data.overview} currentUserId={data.session.userId} />;
}
