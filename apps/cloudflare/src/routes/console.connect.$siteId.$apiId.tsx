import { createFileRoute } from "@tanstack/react-router";
import { SiteConnectionSetup } from "@/components/connections/site-connection-setup.tsx";
import { getSiteConnectionSetup } from "@/server/connection-setup-fns.ts";

/** Sets up the connection a live site asks for. The site's shell shows this page in its own access dialog. */
export const Route = createFileRoute("/console/connect/$siteId/$apiId")({
  staticData: { framed: true },
  loader: ({ params }) => getSiteConnectionSetup({ data: params }),
  head: () => ({ meta: [{ title: "Set up connection — Flamingo" }] }),
  component: ConnectPage,
});

function ConnectPage() {
  return (
    <main>
      <SiteConnectionSetup state={Route.useLoaderData()} />
    </main>
  );
}
