import { createFileRoute } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import { DocsIndexView } from "@/components/docs-view.tsx";

const getDocsOrigin = createServerFn({ method: "GET" }).handler(async (): Promise<string> => {
  return new URL(getRequest().url).origin;
});

export const Route = createFileRoute("/docs/")({
  loader: async () => ({
    origin: typeof window !== "undefined" ? window.location.origin : await getDocsOrigin(),
  }),
  component: DocsIndexPage,
  head: () => ({
    meta: [{ title: "Docs — Flamingo" }],
  }),
});

function DocsIndexPage() {
  const { origin } = Route.useLoaderData();
  return <DocsIndexView origin={origin} />;
}
