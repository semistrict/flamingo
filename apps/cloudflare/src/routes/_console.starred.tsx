import { createFileRoute } from "@tanstack/react-router";
import { validateWorkspaceSearch } from "@/components/console-ux-helpers.ts";

export const Route = createFileRoute("/_console/starred")({
  validateSearch: validateWorkspaceSearch,
  head: () => ({ meta: [{ title: "Starred — Flamingo Console" }] }),
  component: () => null,
});
