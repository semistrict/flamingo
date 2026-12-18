import { createFileRoute } from "@tanstack/react-router";
import { validateWorkspaceSearch } from "@/components/console-ux-helpers.ts";

export const Route = createFileRoute("/_console/databases")({
  validateSearch: validateWorkspaceSearch,
  head: () => ({ meta: [{ title: "Databases — Flamingo Console" }] }),
  component: () => null,
});
