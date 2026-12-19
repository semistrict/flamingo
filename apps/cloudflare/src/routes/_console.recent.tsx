import { createFileRoute, redirect } from "@tanstack/react-router";
import { validateWorkspaceSearch } from "@/components/console-ux-helpers.ts";

export const Route = createFileRoute("/_console/recent")({
  validateSearch: validateWorkspaceSearch,
  beforeLoad: ({ search, location }) => {
    throw redirect({
      to: "/",
      search: { ...(search.q ? { q: search.q } : {}), filter: "recent" },
      hash: location.hash || undefined,
      replace: true,
    });
  },
  component: () => null,
});
