import { createFileRoute } from "@tanstack/react-router";
import { validateWorkspaceSearch } from "@/components/console-ux-helpers.ts";

export const Route = createFileRoute("/_console/edited")({
  validateSearch: validateWorkspaceSearch,
  head: () => ({ meta: [{ title: "Recently Edited — Flamingo Console" }] }),
  component: () => null,
});
