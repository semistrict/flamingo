import { createFileRoute } from "@tanstack/react-router";
import { getHomeState } from "@/server/console-fns.ts";
import { LandingView } from "@/components/landing-view";
import {
  ConsoleHome,
  HOME_MAGIC_VIEWS,
  type HomeSearch,
  type MagicView,
} from "@/components/console-home";

const VALID_VIEWS = new Set<string>(HOME_MAGIC_VIEWS);

export const Route = createFileRoute("/")({
  validateSearch: (search: Record<string, unknown>): HomeSearch => {
    const rawFolder = typeof search.folder === "string" ? search.folder.trim() : "";
    const rawView = typeof search.view === "string" ? search.view.trim() : "";
    const rawQuery = typeof search.q === "string" ? search.q : "";
    const out: HomeSearch = {};
    if (rawFolder) {
      out.folder = rawFolder;
    } else if (rawView && VALID_VIEWS.has(rawView) && rawView !== "sites") {
      out.view = rawView as MagicView;
    }
    if (rawQuery.trim()) {
      out.q = rawQuery;
    }
    return out;
  },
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
  const search = Route.useSearch();

  if (!data.session || !data.overview) {
    return <LandingView origin={data.origin} bouncerIssuer={data.bouncerIssuer} />;
  }

  return (
    <ConsoleHome
      initialOverview={data.overview}
      currentUserId={data.session.userId}
      sessionId={data.session.sessionId}
      impersonating={data.session.impersonating}
      search={search}
    />
  );
}
