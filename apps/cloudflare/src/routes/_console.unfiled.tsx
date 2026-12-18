import { createFileRoute } from "@tanstack/react-router";
import { validateWorkspaceSearch } from "@/components/console-ux-helpers.ts";

export const Route = createFileRoute("/_console/unfiled")({
  validateSearch: validateWorkspaceSearch,
  head: () => ({ meta: [{ title: "Unfiled — Flamingo Console" }] }),
  component: () => null,
});
