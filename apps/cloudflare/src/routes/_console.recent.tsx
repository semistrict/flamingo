import { createFileRoute } from "@tanstack/react-router";
import { validateWorkspaceSearch } from "@/components/console-ux-helpers.ts";

export const Route = createFileRoute("/_console/recent")({
  validateSearch: validateWorkspaceSearch,
  head: () => ({ meta: [{ title: "New (24h) — Flamingo Console" }] }),
  component: () => null,
});
