import { createFileRoute, useLoaderData } from "@tanstack/react-router";
import { validateWorkspaceSearch } from "@/components/console-ux-helpers.ts";
import { StarterGallery } from "@/components/home/starter-gallery";

export const Route = createFileRoute("/_console/templates")({
  validateSearch: validateWorkspaceSearch,
  head: () => ({ meta: [{ title: "Starter Gallery — Flamingo Console" }] }),
  component: StarterGalleryRoute,
});

function StarterGalleryRoute() {
  const data = useLoaderData({ from: "/_console" });
  const search = Route.useSearch();

  if (!data.session || !data.overview) {
    return null;
  }

  return (
    <StarterGallery
      overview={data.overview}
      sessionId={data.session.sessionId}
      impersonating={data.session.impersonating}
      initialQuery={search.q}
    />
  );
}
