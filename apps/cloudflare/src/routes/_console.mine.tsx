import { createFileRoute, redirect } from "@tanstack/react-router";
import {
  mergeWorkspaceRedirectSearch,
  validateWorkspaceSearch,
} from "@/components/console-ux-helpers.ts";

export const Route = createFileRoute("/_console/mine")({
  validateSearch: validateWorkspaceSearch,
  beforeLoad: ({ search, location }) => {
    throw redirect({
      to: "/",
      search: mergeWorkspaceRedirectSearch(search, { filters: ["mine"] }),
      hash: location.hash || undefined,
      replace: true,
    });
  },
  component: () => null,
});
