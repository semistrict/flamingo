import { createFileRoute } from "@tanstack/react-router";
import { validateWorkspaceSearch } from "@/components/console-ux-helpers.ts";

export const Route = createFileRoute("/_console/templates")({
  validateSearch: validateWorkspaceSearch,
  head: () => ({ meta: [{ title: "Templates — Flamingo Console" }] }),
  component: () => null,
});
