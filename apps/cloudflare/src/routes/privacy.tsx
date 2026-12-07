import { createFileRoute } from "@tanstack/react-router";
import { findDocPage } from "@/docs-bundle.ts";
import { DocsArticleView } from "@/components/docs-view.tsx";

export const Route = createFileRoute("/privacy")({
  component: PrivacyPage,
  head: () => ({
    meta: [{ title: "Privacy Policy — Flamingo" }],
  }),
});

function PrivacyPage() {
  const page = findDocPage("privacy")!;
  return <DocsArticleView page={page} />;
}
