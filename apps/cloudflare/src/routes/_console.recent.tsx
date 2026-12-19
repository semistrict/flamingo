import { createFileRoute, redirect } from "@tanstack/react-router";
import {
  mergeWorkspaceRedirectSearch,
  validateWorkspaceSearch,
} from "@/components/console-ux-helpers.ts";

export const Route = createFileRoute("/_console/recent")({
  validateSearch: validateWorkspaceSearch,
  beforeLoad: ({ search, location }) => {
    throw redirect({
      to: "/",
      search: mergeWorkspaceRedirectSearch(search, { filters: ["recent"] }),
      hash: location.hash || undefined,
      replace: true,
    });
  },
  component: () => null,
});
