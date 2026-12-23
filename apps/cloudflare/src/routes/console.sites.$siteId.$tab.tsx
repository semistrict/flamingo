import { createFileRoute, notFound } from "@tanstack/react-router";
import {
  isInspectorRouteTab,
  validateInspectorSearch,
} from "@/components/console-ux-helpers.ts";

export const Route = createFileRoute("/console/sites/$siteId/$tab")({
  validateSearch: validateInspectorSearch,
  beforeLoad: ({ params }) => {
    if (!isInspectorRouteTab(params.tab)) {
      throw notFound();
    }
  },
  component: () => null,
});
