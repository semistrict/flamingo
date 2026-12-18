import { createFileRoute } from "@tanstack/react-router";
import { validateWorkspaceSearch } from "@/components/console-ux-helpers.ts";

export const Route = createFileRoute("/_console/mine")({
  validateSearch: validateWorkspaceSearch,
  head: () => ({ meta: [{ title: "Created by Me — Flamingo Console" }] }),
  component: () => null,
});
