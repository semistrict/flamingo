import { createFileRoute } from "@tanstack/react-router";
import { validateInspectorSearch } from "@/components/console-ux-helpers.ts";

export const Route = createFileRoute("/console/databases/$databaseId/")({
  validateSearch: validateInspectorSearch,
  component: () => null,
});
