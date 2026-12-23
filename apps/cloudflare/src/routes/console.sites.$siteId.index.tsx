import { createFileRoute } from "@tanstack/react-router";
import { validateInspectorSearch } from "@/components/console-ux-helpers.ts";

export const Route = createFileRoute("/console/sites/$siteId/")({
  validateSearch: validateInspectorSearch,
  component: () => null,
});
