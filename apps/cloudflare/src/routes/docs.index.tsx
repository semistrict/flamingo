import { createFileRoute } from "@tanstack/react-router";
import { DocsIndexView } from "@/components/docs-view.tsx";

export const Route = createFileRoute("/docs/")({
  component: DocsIndexPage,
  head: () => ({
    meta: [{ title: "Docs — Flamingo" }],
  }),
});

function DocsIndexPage() {
  return <DocsIndexView />;
}
