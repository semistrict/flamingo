import { createFileRoute } from "@tanstack/react-router";
import { validateWorkspaceSearch } from "@/components/console-ux-helpers.ts";

export const Route = createFileRoute("/_console/inbox")({
  validateSearch: validateWorkspaceSearch,
  head: () => ({ meta: [{ title: "Inbox — Flamingo Console" }] }),
  component: () => null,
});
