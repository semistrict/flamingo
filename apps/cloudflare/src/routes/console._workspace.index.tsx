import { createFileRoute } from "@tanstack/react-router";
import { validateWorkspaceSearch } from "@/components/console-ux-helpers.ts";

export const Route = createFileRoute("/console/_workspace/")({
  validateSearch: validateWorkspaceSearch,
  component: () => null,
});
