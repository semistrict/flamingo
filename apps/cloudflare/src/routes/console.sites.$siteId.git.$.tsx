import { createFileRoute, notFound } from "@tanstack/react-router";
import { validateInspectorSearch } from "@/components/console-ux-helpers.ts";
import { parseGitLocation } from "@/components/inspector/git/git-location.ts";

/** Inside the Git tab: `git/files/<path>`, `git/commits`, `git/commits/<oid>`. */
export const Route = createFileRoute("/console/sites/$siteId/git/$")({
  validateSearch: validateInspectorSearch,
  beforeLoad: ({ params }) => {
    if (!parseGitLocation(params._splat ?? "")) {
      throw notFound();
    }
  },
  component: () => null,
});
