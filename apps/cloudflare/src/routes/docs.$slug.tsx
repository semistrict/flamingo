import { createFileRoute, Link } from "@tanstack/react-router";
import { findDocPage } from "@/docs-bundle.ts";
import { DocsArticleView } from "@/components/docs-view.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card.tsx";
import { getOptionalSessionId } from "@/server/console-fns.ts";

export const Route = createFileRoute("/docs/$slug")({
  loader: async ({ params }) => ({
    sessionId: params.slug === "getting-started" ? await getOptionalSessionId() : null,
  }),
  component: DocsSlugPage,
  head: ({ params }) => {
    const page = findDocPage(params.slug);
    return {
      meta: [{ title: page ? `${page.title} — Flamingo Docs` : "Doc Not Found — Flamingo" }],
    };
  },
});

function DocsSlugPage() {
  const { slug } = Route.useParams();
  const { sessionId } = Route.useLoaderData();
  const page = findDocPage(slug);

  if (!page) {
    return (
      <div className="mx-auto flex min-h-screen max-w-xl items-center justify-center px-5">
        <Card className="w-full">
          <CardHeader>
            <CardTitle>Documentation page not found</CardTitle>
            <CardDescription>
              No documentation guide exists for{" "}
              <code className="font-mono text-foreground">{slug}</code>.
            </CardDescription>
          </CardHeader>
          <CardContent className="flex gap-2">
            <Button render={<Link to="/docs" />}>Browse All Docs</Button>
            <Button variant="outline" render={<Link to="/console" />}>
              Back to Console
            </Button>
          </CardContent>
        </Card>
      </div>
    );
  }

  return <DocsArticleView page={page} sessionId={sessionId} />;
}
