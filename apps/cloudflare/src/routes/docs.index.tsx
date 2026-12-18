import { createFileRoute } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import { DocsIndexView } from "@/components/docs-view.tsx";
import { getOptionalSessionId } from "@/server/console-fns.ts";

const getDocsOrigin = createServerFn({ method: "GET" }).handler(async (): Promise<string> => {
  return new URL(getRequest().url).origin;
});

export const Route = createFileRoute("/docs/")({
  loader: async () => {
    const [origin, sessionId] = await Promise.all([
      typeof window !== "undefined" ? Promise.resolve(window.location.origin) : getDocsOrigin(),
      getOptionalSessionId(),
    ]);
    return { origin, sessionId };
  },
  component: DocsIndexPage,
  head: () => ({
    meta: [{ title: "Docs — Flamingo" }],
  }),
});

function DocsIndexPage() {
  const { origin, sessionId } = Route.useLoaderData();
  return <DocsIndexView origin={origin} sessionId={sessionId} />;
}
