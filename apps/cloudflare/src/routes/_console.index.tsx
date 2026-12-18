import { createFileRoute, redirect } from "@tanstack/react-router";
import {
  resolveLegacyWorkspaceRedirect,
  validateWorkspaceSearch,
} from "@/components/console-ux-helpers.ts";

export const Route = createFileRoute("/_console/")({
  validateSearch: validateWorkspaceSearch,
  beforeLoad: ({ location }) => {
    const rawParams: Record<string, string> = {};
    for (const [key, value] of new URLSearchParams(location.searchStr).entries()) {
      rawParams[key] = value;
    }
    const target = resolveLegacyWorkspaceRedirect(rawParams);
    if (target) {
      throw redirect({
        ...target,
        hash: location.hash || undefined,
        replace: true,
      });
    }
  },
  component: () => null,
});
