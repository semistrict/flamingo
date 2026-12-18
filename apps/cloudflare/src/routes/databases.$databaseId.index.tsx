import { createFileRoute, redirect } from "@tanstack/react-router";
import {
  resolveLegacyInspectorRedirect,
  validateInspectorSearch,
} from "@/components/console-ux-helpers.ts";

export const Route = createFileRoute("/databases/$databaseId/")({
  validateSearch: validateInspectorSearch,
  beforeLoad: ({ params, location }) => {
    const target = resolveLegacyInspectorRedirect(
      params.databaseId,
      location.searchStr,
      location.hash,
    );
    if (target) {
      throw redirect({
        ...target,
        replace: true,
      });
    }
  },
  component: () => null,
});
