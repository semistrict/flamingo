import { createFileRoute, redirect } from "@tanstack/react-router";
import { getLandingState } from "@/server/console-fns.ts";
import { LandingView } from "@/components/landing-view";

export const Route = createFileRoute("/")({
  loader: async () => {
    const state = await getLandingState();
    if (state.signedIn) {
      throw redirect({ to: "/console" });
    }
    return state;
  },
  head: () => ({
    meta: [{ title: "Flamingo — Agent-Native Backend-as-a-Service" }],
  }),
  component: LandingRoute,
});

function LandingRoute() {
  const data = Route.useLoaderData();
  return <LandingView origin={data.origin} bouncerIssuer={data.bouncerIssuer} />;
}
