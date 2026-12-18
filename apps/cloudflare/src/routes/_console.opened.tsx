import { createFileRoute } from "@tanstack/react-router";
import { validateWorkspaceSearch } from "@/components/console-ux-helpers.ts";

export const Route = createFileRoute("/_console/opened")({
  validateSearch: validateWorkspaceSearch,
  head: () => ({ meta: [{ title: "Recently Opened — Flamingo Console" }] }),
  component: () => null,
});
