import { createFileRoute } from "@tanstack/react-router";
import { validateWorkspaceSearch } from "@/components/console-ux-helpers.ts";

export const Route = createFileRoute("/_console/folders/$folderId")({
  validateSearch: validateWorkspaceSearch,
  head: () => ({ meta: [{ title: "Folder — Flamingo Console" }] }),
  component: () => null,
});
