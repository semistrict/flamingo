import { createFileRoute, notFound, redirect } from "@tanstack/react-router";
import {
  isInspectorRouteTab,
  validateInspectorSearch,
} from "@/components/console-ux-helpers.ts";

export const Route = createFileRoute("/console/sites/$siteId/$tab")({
  validateSearch: validateInspectorSearch,
  beforeLoad: ({ params }) => {
    // Flamingo CLI 0.7.0 and older open the audit log, now part of the logs, at an address of its own.
    if (params.tab === "audit") {
      throw redirect({ to: "/console/sites/$siteId/$tab", params: { siteId: params.siteId, tab: "logs" } });
    }
    if (!isInspectorRouteTab(params.tab)) {
      throw notFound();
    }
  },
  component: () => null,
});
