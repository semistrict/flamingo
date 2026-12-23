import { createFileRoute } from "@tanstack/react-router";
import { validateWorkspaceSearch } from "@/components/console-ux-helpers.ts";
import { getInitialInboxState } from "@/server/console-fns.ts";

export const Route = createFileRoute("/console/_workspace/inbox")({
  validateSearch: validateWorkspaceSearch,
  staleTime: 0,
  gcTime: 0,
  loader: () => getInitialInboxState(),
  head: () => ({ meta: [{ title: "Inbox — Flamingo Console" }] }),
  component: () => null,
});
